import type { Command } from 'commander';
import * as clack from '@clack/prompts';
import {
  createBranchApi,
  getBranchApi,
  listBranchesApi,
  NETWORK_ERROR_CODE,
} from '../../lib/api/platform.js';
import { probeBackendHealth } from '../../lib/api/oss.js';
import { CLIError, getRootOpts, handleError, isTransientApiError } from '../../lib/errors.js';
import { isInteractive } from '../../lib/prompts.js';
import { requireAuth } from '../../lib/credentials.js';
import { buildOssHost, getProjectConfig } from '../../lib/config.js';
import { outputJson, outputInfo, outputSuccess } from '../../lib/output.js';
import { captureEvent, shutdownAnalytics } from '../../lib/analytics.js';
import { runBranchSwitch } from './switch.js';
import { readBranchWithRetry } from './poll.js';
import type { Branch, BranchMode } from '../../types.js';

const POLL_INTERVAL_MS = 3_000;
// `branch_state` reaching 'ready' and the branch's own host answering are two
// different events, and the gap between them has been measured in MINUTES
// (2 min and 11.5 min on ap-southeast). A 5-minute ceiling reported the slower
// one as "still creating" when it was simply not finished yet, so the budget
// now covers the observed range with headroom.
const POLL_TIMEOUT_MS = 15 * 60 * 1_000;
// Once the control plane says ready, wait for the data plane too. Until this
// passes, every subsequent command against the branch fails. The ready-to-
// serving measurements above come from InsForge/InsForge#1790.
const HEALTH_TIMEOUT_MS = 10 * 60 * 1_000;
const HEALTH_INTERVAL_MS = 5_000;
// Tolerance for clock skew when deciding whether a branch is the one we just
// asked for. Generous on purpose: the cost of being slightly wide is adopting a
// branch someone created seconds ago under the same name; the cost of being too
// narrow is orphaning a billing resource, which is the bug this exists to fix.
const CREATED_AT_SKEW_MS = 60_000;
// Sentinel parked in the poll's `lastState` while control-plane reads are
// failing, so the next successful read re-announces the real state even if it
// has not changed. No branch_state can collide with it.
const UNREACHABLE_STATE = '__control-plane-unreachable__';
// Retries for the post-timeout read that decides the command's verdict. Inside
// the loop the interval is the retry; this one has no second chance.
const FINAL_READ_ATTEMPTS = 3;

export function registerBranchCreateCommand(branch: Command): void {
  branch
    .command('create <name>')
    .description('Create a branch from the currently linked project')
    .option('--mode <mode>', 'full | schema-only', 'full')
    .option('--no-switch', 'Do not auto-switch context after creation')
    .action(async (name: string, opts: { mode: string; switch: boolean }, cmd) => {
      const { json, apiUrl } = getRootOpts(cmd);
      try {
        await requireAuth(apiUrl);
        const project = getProjectConfig();
        if (!project) {
          throw new CLIError('No project linked. Run `insforge link` first.');
        }
        // Disallow nested branching at the CLI layer (cloud-backend rejects too,
        // but a clear local error saves a round-trip).
        if (project.branched_from) {
          throw new CLIError(
            "This directory is currently switched to a branch. Run `insforge branch switch --parent` first, then create a new branch from the parent.",
          );
        }
        if (opts.mode !== 'full' && opts.mode !== 'schema-only') {
          throw new CLIError(`Invalid --mode: ${opts.mode} (must be "full" or "schema-only")`);
        }
        const mode = opts.mode as BranchMode;

        // Single spinner spans the slow POST, provisioning poll, and the
        // optional auto-switch. The user sees continuous progress instead of a
        // 2-minute silent hang, and a switch failure is rendered with the same
        // red error frame as a create failure (no misleading "ready" line
        // before an error). JSON mode skips the spinner — `outputJson({ branch:
        // ready })` below remains the sole authoritative output.
        const spinner = !json && isInteractive ? clack.spinner() : null;
        let ready: Branch;
        // Whether the branch's own host answered. Separate from `provisioned`
        // because the branch can be genuinely created and genuinely unusable,
        // and the exit status has to reflect the second one.
        let serving = false;
        // Tracks whether the branch reached `ready` state in the cloud — once
        // true, any later throw is a switch failure (local), not a creation
        // failure. Lets the catch render an accurate message instead of the
        // misleading "creation failed" line for an already-created branch.
        let provisioned = false;
        try {
          spinner?.start(`Creating branch '${name}'...`);
          const requestedAt = Date.now() - CREATED_AT_SKEW_MS;
          const created = await createBranchOrAdopt(
            project.project_id,
            { mode, name },
            apiUrl,
            requestedAt,
          );
          captureEvent(project.project_id, 'cli_branch_create', {
            mode,
            parent_project_id: project.project_id,
          });
          spinner?.message(`Branch '${name}' created (appkey: ${created.appkey}). Provisioning...`);
          ready = await pollUntilReady(created.id, apiUrl, spinner);
          provisioned = ready.branch_state === 'ready';

          // 'ready' is a control-plane state: it means the provisioning job
          // returned, not that the branch answers. Confirm the data plane
          // before reporting success, otherwise the very next command the user
          // runs — including the auto-switch below — hits a host that resets.
          if (provisioned) {
            spinner?.message('Branch ready. Waiting for it to start serving...');
            serving = await waitUntilServing(ready, spinner);
            if (!serving) provisioned = false;
          }

          if (provisioned && opts.switch) {
            spinner?.message('Branch ready. Switching context...');
            // silent: true always — the spinner owns user-facing output, and
            // runBranchSwitch's outputSuccess would otherwise interleave with
            // the active spinner frame.
            await runBranchSwitch({ name, apiUrl, json, silent: true });
            spinner?.stop(`Branch '${name}' is ready and active`);
          } else if (provisioned) {
            spinner?.stop(`Branch '${name}' is ready`);
          } else if (ready.branch_state === 'ready') {
            spinner?.stop(
              `Branch '${name}' reports ready but is not serving yet — retry your next command shortly`,
              1,
            );
          } else {
            spinner?.stop(`Branch '${name}' is in '${ready.branch_state}' state`);
          }
        } catch (err) {
          if (provisioned) {
            spinner?.stop(
              `Branch '${name}' is ready, but switching context failed — run \`insforge branch switch ${name}\` to retry`,
              1,
            );
          } else {
            spinner?.stop(`Branch '${name}' creation failed`, 1);
          }
          throw err;
        }

        // Emit the branch identity BEFORE any failure is raised: the branch
        // exists and is billing, so a caller must be able to find and delete it
        // even when this command is about to exit non-zero.
        if (json) {
          outputJson({ branch: ready, serving });
        } else if (ready.branch_state === 'ready' && serving) {
          if (!isInteractive) {
            outputSuccess(`Branch '${name}' is ready${opts.switch ? ' and active' : ''}`);
          }
          if (opts.switch) {
            outputInfo(
              '⚠ Re-source your dev server env (.env) to pick up the new INSFORGE_URL / ANON_KEY.',
            );
          }
        } else if (ready.branch_state === 'ready') {
          outputInfo(
            `Branch '${name}' exists but its host is not serving yet. Run \`insforge branch list\` to check, or \`insforge branch delete ${name}\` to remove it.`,
          );
        } else {
          outputInfo(
            `Branch '${name}' is still in '${ready.branch_state}' state. Run \`insforge branch list\` to check.`,
          );
        }

        // Exit non-zero when the branch cannot be used. Reporting success here
        // is what lets automation continue straight into a host that resets —
        // the failure mode this whole change exists to remove. Two outcomes are
        // "not usable", and both must fail: the branch never finished
        // provisioning (still non-'ready' after the poll budget), and the branch
        // is 'ready' but its host never started serving.
        if (ready.branch_state !== 'ready') {
          throw new CLIError(
            `Branch '${name}' was created but did not finish provisioning (still '${ready.branch_state}') within ${
              Math.round(POLL_TIMEOUT_MS / 60_000)
            } minutes.`,
          );
        }
        if (!serving) {
          throw new CLIError(
            `Branch '${name}' was created but its host did not start serving within ${
              Math.round(HEALTH_TIMEOUT_MS / 60_000)
            } minutes.`,
          );
        }
      } catch (err) {
        handleError(err, json);
      } finally {
        await shutdownAnalytics();
      }
    });
}

/**
 * Create the branch, and if the request fails ambiguously at the transport or
 * gateway layer, check whether it was created anyway before giving up.
 *
 * `createBranchApi` carries no idempotency key, and a reset on the RESPONSE leg
 * leaves a fully created, billing branch behind while the CLI exits non-zero.
 * The caller then has no id, no name in the output, and no reason to believe
 * anything exists — so the branch is silently orphaned. `branch list` is
 * authoritative here, and it is a control-plane call, so it still works while
 * the branch's own host is unreachable.
 *
 * Two guards keep this from adopting something it did not create — a duplicate
 * name is a REJECTION, not an ambiguous failure, and adopting on it would
 * switch the caller into someone else's branch with a different mode and
 * different data:
 *
 *   1. only a tagged transport failure or a 502/503/504 gateway failure is
 *      eligible; other HTTP/API rejections (duplicate name, quota, auth)
 *      rethrow untouched;
 *   2. the branch must have been created at or after the moment we sent the
 *      request, so a pre-existing same-name branch is never a candidate;
 *   3. the branch's mode must match what we asked for.
 *
 * Guard 3 narrows a residual collision the timestamp window alone cannot close:
 * a collaborator creating a same-name branch inside the skew window, at the same
 * moment our own request loses its response leg, would otherwise be adoptable —
 * and with the default `--switch` that would silently move local context onto
 * their branch. Requiring a mode match makes that require an even more specific
 * coincidence (same name AND same mode AND the same ~60s AND our transport
 * or gateway failure). The real fix is a server-issued idempotency/request token
 * on `createBranchApi`; until that exists, this is the tightest client-side
 * guard.
 * Reported upstream: InsForge/InsForge#1790.
 *
 * When no matching branch turns up, the original error is rethrown unchanged —
 * so guard 1 accepting proxy statuses cannot mask a request the backend never
 * acted on.
 *
 * Deliberately NARROWER than `isTransientApiError`, which the poll uses:
 *   - 500 is excluded. That is the application's own answer, so it is more
 *     likely an authoritative rejection than a lost response, and adopting on
 *     it would widen the window in which a collaborator's same-name branch
 *     could be picked up and switched into (the residual collision above).
 *     Re-reading a status after a 500 is free; adopting after one is not.
 *   - 408/429 are excluded. A rate limit or a timeout on the POST means the
 *     request was refused, not lost — nothing was created to adopt.
 */
const PROXY_STATUSES = new Set([502, 503, 504]);

function isAmbiguousCreateFailure(err: unknown): boolean {
  if (!(err instanceof CLIError)) return false;
  if (err.code === NETWORK_ERROR_CODE) return true;
  return err.statusCode !== undefined && PROXY_STATUSES.has(err.statusCode);
}

async function createBranchOrAdopt(
  parentId: string,
  body: { mode: BranchMode; name: string },
  apiUrl: string | undefined,
  requestedAt: number,
): Promise<Branch> {
  try {
    return await createBranchApi(parentId, body, apiUrl);
  } catch (err) {
    if (!isAmbiguousCreateFailure(err)) throw err;
    const existing = await listBranchesApi(parentId, apiUrl)
      .then(branches =>
        branches.find(
          branch =>
            branch.name === body.name &&
            branch.branch_metadata?.mode === body.mode &&
            Date.parse(branch.branch_created_at) >= requestedAt,
        ),
      )
      .catch(() => undefined);
    if (!existing) throw err;
    return existing;
  }
}

/**
 * Poll the branch's own host until it serves, so 'ready' means usable.
 *
 * Returns false rather than throwing when the budget runs out: the branch DOES
 * exist and is billing, so the command must still report its name and id and
 * must not look like a failed creation.
 */
async function waitUntilServing(
  branch: Branch,
  spinner: ReturnType<typeof clack.spinner> | null,
): Promise<boolean> {
  const baseUrl = buildOssHost(branch.appkey, branch.region);
  const start = Date.now();
  let announced = false;
  while (Date.now() - start < HEALTH_TIMEOUT_MS) {
    const health = await probeBackendHealth(baseUrl);
    if (health.reachable) return true;
    if (spinner && !announced) {
      spinner.message(`Branch is provisioning its instance (${baseUrl} not answering yet)...`);
      announced = true;
    }
    await new Promise(r => setTimeout(r, HEALTH_INTERVAL_MS));
  }
  return false;
}

/**
 * Poll the control plane until the branch reaches a terminal state.
 *
 * A failed READ is not a failed branch: a 502 mid-poll must not end the command
 * while the backend goes on to mark the branch ready, leaving a real, billing
 * branch behind a non-zero exit. Transient failures therefore consume a poll
 * interval and nothing more; only a real rejection (auth, 404, a terminal
 * branch state) ends the loop early.
 */
async function pollUntilReady(
  branchId: string,
  apiUrl: string | undefined,
  spinner: ReturnType<typeof clack.spinner> | null,
): Promise<Branch> {
  const start = Date.now();
  let lastState = '';
  // Last state actually observed, so a read failure at the very end of the
  // budget still reports what the branch was doing instead of an API error.
  let lastBranch: Branch | null = null;
  while (Date.now() - start < POLL_TIMEOUT_MS) {
    let branch: Branch;
    try {
      branch = await getBranchApi(branchId, apiUrl);
    } catch (err) {
      if (!isTransientApiError(err)) throw err;
      if (spinner && lastState !== UNREACHABLE_STATE) {
        spinner.message('Control plane is not answering; still provisioning, retrying...');
        lastState = UNREACHABLE_STATE;
      }
      await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));
      continue;
    }
    lastBranch = branch;
    if (branch.branch_state === 'ready') return branch;
    if (branch.branch_state === 'deleted' || branch.branch_state === 'conflicted') {
      throw new CLIError(`Branch creation failed (state: ${branch.branch_state})`);
    }
    if (spinner && branch.branch_state !== lastState) {
      spinner.message(`Provisioning branch (state: ${branch.branch_state})...`);
      lastState = branch.branch_state;
    }
    await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));
  }
  // Timed out — re-check terminal failure states so a state flip just before
  // the deadline is not silently reported as “still in state …”. This read
  // decides the command's verdict, so it gets its own retries: a branch that
  // reached 'ready' right at the deadline would otherwise be reported as stuck
  // — a genuine success inverted by one unlucky 502.
  //
  // Only if all of those fail does it fall back to the last observed state,
  // rather than turning a timeout into an API error about a branch that
  // exists: the caller needs the id and appkey printed to find and delete it.
  // (`branch reset` has no identity to emit and exits 0 on a non-ready state,
  // so it refuses to guess there instead.)
  const branch = await readBranchWithRetry(
    branchId,
    apiUrl,
    FINAL_READ_ATTEMPTS,
    POLL_INTERVAL_MS,
  ).catch((err: unknown) => {
    if (!isTransientApiError(err) || !lastBranch) throw err;
    return lastBranch;
  });
  if (branch.branch_state === 'deleted' || branch.branch_state === 'conflicted') {
    throw new CLIError(`Branch creation failed (state: ${branch.branch_state})`);
  }
  return branch;
}
