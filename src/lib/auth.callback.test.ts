import { describe, it, expect } from 'vitest';
import { startCallbackServer } from './auth.js';

describe('startCallbackServer HTML escaping', () => {
  it('escapes HTML special characters in error_description', async () => {
    const callback = await startCallbackServer();
    try {
      const payload = '<script>alert("xss" & \'1\')</script>';
      const resultRejection = callback.result.catch((err: Error) => err);

      const res = await fetch(
        `http://127.0.0.1:${callback.port}/callback?error=access_denied&error_description=${encodeURIComponent(payload)}`
      );
      const html = await res.text();

      expect(res.status).toBe(200);
      expect(html).not.toContain('<script>');
      expect(html).toContain(
        '&lt;script&gt;alert(&quot;xss&quot; &amp; &#39;1&#39;)&lt;/script&gt;'
      );

      const err = await resultRejection;
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe(payload);
    } finally {
      callback.close();
    }
  });

  it('escapes HTML special characters in error when error_description is absent', async () => {
    const callback = await startCallbackServer();
    try {
      const payload = '<img src=x onerror=alert(1)>';
      const resultRejection = callback.result.catch((err: Error) => err);

      const res = await fetch(
        `http://127.0.0.1:${callback.port}/callback?error=${encodeURIComponent(payload)}`
      );
      const html = await res.text();

      expect(res.status).toBe(200);
      expect(html).not.toContain('<img');
      expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');

      const err = await resultRejection;
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe(payload);
    } finally {
      callback.close();
    }
  });
});
