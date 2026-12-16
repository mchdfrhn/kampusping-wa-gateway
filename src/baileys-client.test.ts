/**
 * The Baileys client wiring, driven through a fake socket, fake timers and a manual clock
 * (no network, no real WhatsApp).
 */
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  CONNECTION_FAILURE_CODE,
  createBaileysClient,
  DisconnectReason,
  LOGOUT_TIMEOUT_MS,
  STABLE_CONNECTION_MS,
} from './baileys.js';
import type { GatewayEvent } from './client.js';
import { closeWith, fakeBaileysDeps, type FakeDepsOptions } from './test/fake-socket.js';
import { captureLogger, flush, silentLogger, withTempDir } from './test/fakes.js';

function warnings(lines: string[]): string[] {
  return lines.filter((line) => line.includes('"level":40'));
}

async function startClient(
  dir: string,
  logger = silentLogger(),
  fakeOptions: FakeDepsOptions = {},
  fetchWaVersion = true,
) {
  const fake = fakeBaileysDeps(fakeOptions);
  const client = createBaileysClient({
    authDir: join(dir, 'auth'),
    logger,
    baileysLogLevel: 'silent',
    fetchWaVersion,
    deps: fake.deps,
  });
  const events: GatewayEvent[] = [];
  client.onEvent((event) => events.push(event));
  await client.start();
  await fake.waitForSockets(1);
  return { client, fake, events };
}

describe('Baileys client wiring', () => {
  for (const [code, name] of [
    [DisconnectReason.connectionReplaced, 'replaced'],
    [DisconnectReason.forbidden, 'forbidden'],
    [DisconnectReason.loggedOut, 'logged out'],
    [DisconnectReason.badSession, 'bad session'],
    [DisconnectReason.multideviceMismatch, 'multidevice mismatch'],
  ] as const) {
    it(`test_terminal_close_${name.replace(' ', '_')}_stays_disconnected_and_warns_once`, async () => {
      await withTempDir(async (dir) => {
        const { logger, lines } = captureLogger();
        const { client, fake, events } = await startClient(dir, logger);
        fake.sockets[0]!.emit('connection.update', { connection: 'open' });
        fake.sockets[0]!.emit('connection.update', closeWith(code));
        await flush();

        expect(client.snapshot()).toEqual({ state: 'disconnected', qr: null });
        expect(events.at(-1)).toEqual({ type: 'connection', state: 'disconnected' });
        expect(fake.pendingTimers()).toEqual([]); // no reconnect scheduled
        expect(fake.sockets).toHaveLength(1);
        const warned = warnings(lines);
        expect(warned).toHaveLength(1);
        expect(warned[0]).toContain(`"code":${code}`);
      });
    });
  }

  it('test_flapping_connection_backs_off_and_only_a_stable_one_resets', async () => {
    await withTempDir(async (dir) => {
      const { fake } = await startClient(dir);
      const delays: number[] = [];
      for (let i = 0; i < 3; i += 1) {
        const socket = fake.sockets.at(-1)!;
        socket.emit('connection.update', { connection: 'open' });
        fake.clock.now += 5000; // drops after 5 s every time
        socket.emit('connection.update', closeWith(DisconnectReason.connectionClosed));
        delays.push(fake.fireLast().ms);
        await fake.waitForSockets(i + 2);
      }
      expect(delays).toEqual([2000, 4000, 8000]);
      expect(fake.sockets).toHaveLength(4);

      // This one stays open for the stability threshold: the backoff starts over.
      const stable = fake.sockets.at(-1)!;
      stable.emit('connection.update', { connection: 'open' });
      fake.clock.now += STABLE_CONNECTION_MS;
      stable.emit('connection.update', closeWith(DisconnectReason.connectionLost));
      expect(fake.fireLast().ms).toBe(2000);
    });
  });

  it('test_unscanned_qr_that_expires_is_replaced_at_once_and_the_backoff_does_not_grow', async () => {
    await withTempDir(async (dir) => {
      const { client, fake } = await startClient(dir);
      const delays: number[] = [];
      for (let i = 0; i < 4; i += 1) {
        const socket = fake.sockets.at(-1)!;
        socket.emit('connection.update', { qr: `qr-${i}` });
        expect(client.snapshot().state).toBe('qr');
        // Nobody scanned in time (Baileys: "QR refs attempts ended", code 408). Not a failure:
        // the panel must not flash "Terputus" and the next QR must not wait for a long backoff.
        socket.emit('connection.update', closeWith(DisconnectReason.timedOut));
        expect(client.snapshot()).toEqual({ state: 'connecting', qr: null });
        delays.push(fake.fireLast().ms);
        await fake.waitForSockets(i + 2);
      }
      expect(delays).toEqual([2000, 2000, 2000, 2000]);
    });
  });

  it('test_timeout_of_an_open_session_still_backs_off', async () => {
    await withTempDir(async (dir) => {
      const { client, fake } = await startClient(dir);
      const delays: number[] = [];
      for (let i = 0; i < 2; i += 1) {
        const socket = fake.sockets.at(-1)!;
        socket.emit('connection.update', { connection: 'open' });
        fake.clock.now += 5000;
        socket.emit('connection.update', closeWith(DisconnectReason.timedOut));
        expect(client.snapshot()).toEqual({ state: 'disconnected', qr: null });
        delays.push(fake.fireLast().ms);
        await fake.waitForSockets(i + 2);
      }
      expect(delays).toEqual([2000, 4000]); // a registered number is never retried in a hurry
    });
  });

  it('test_restart_required_restarts_at_once_at_most_three_times_in_a_row', async () => {
    await withTempDir(async (dir) => {
      const { fake } = await startClient(dir);
      const delays: number[] = [];
      for (let i = 0; i < 5; i += 1) {
        fake.sockets.at(-1)!.emit('connection.update', closeWith(DisconnectReason.restartRequired));
        delays.push(fake.fireLast().ms);
        await fake.waitForSockets(i + 2);
      }
      expect(delays).toEqual([0, 0, 0, 2000, 4000]);
    });
  });

  it('test_events_of_a_replaced_socket_are_ignored', async () => {
    await withTempDir(async (dir) => {
      const { client, fake, events } = await startClient(dir);
      const first = fake.sockets[0]!;
      first.emit('connection.update', closeWith(DisconnectReason.connectionClosed));
      fake.fireLast();
      await fake.waitForSockets(2);
      const second = fake.sockets[1]!;
      second.emit('connection.update', { connection: 'open' });
      const before = events.length;

      first.emit('connection.update', closeWith(DisconnectReason.connectionClosed));
      first.emit('messages.update', [{ key: { id: 'OLD', fromMe: true }, update: { status: 3 } }]);
      expect(events).toHaveLength(before);
      expect(client.snapshot().state).toBe('connected');
    });
  });

  it('test_logout_swaps_the_auth_dir_and_old_socket_writes_never_reach_the_new_one', async () => {
    await withTempDir(async (dir) => {
      const auth = join(dir, 'auth');
      let releaseSave: () => void = () => undefined;
      const saveGate = new Promise<void>((resolve) => {
        releaseSave = resolve;
      });
      let saves = 0;
      const { client, fake } = await startClient(dir, silentLogger(), {
        saveCreds: async (authDir) => {
          saves += 1;
          await saveGate;
          await writeFile(join(authDir, 'creds.json'), `save-${saves}`);
        },
      });
      const old = fake.sockets[0]!;
      old.emit('connection.update', { connection: 'open' });
      old.emit('creds.update', {}); // a credential write of the old session is in flight

      const loggingOut = client.logout();
      await flush();
      // The swap waits for the in-flight write of the old session.
      expect((await readdir(dir)).sort()).toEqual(['auth']);
      releaseSave();
      await loggingOut;
      await fake.waitForSockets(2);

      const entries = (await readdir(dir)).sort();
      expect(entries).toHaveLength(2);
      const oldDir = entries.find((entry) => entry.startsWith('auth.old-'))!;
      expect(await readFile(join(dir, oldDir, 'creds.json'), 'utf8')).toBe('save-1');
      expect(old.logoutCalls).toBe(1);
      expect(old.endCalls).toBe(1);

      // Late writes from the old socket are dropped instead of landing in the new session.
      old.emit('creds.update', {});
      await fake.configs[0]!.auth.keys.set({});
      await flush();
      expect(saves).toBe(1);
      expect(fake.keyWrites).toEqual([]);
      expect(await readdir(auth)).toEqual([]);

      // The new session writes normally.
      fake.sockets[1]!.emit('creds.update', {});
      await fake.configs[1]!.auth.keys.set({});
      releaseSave();
      await flush();
      expect(saves).toBe(2);
      expect(fake.keyWrites).toEqual([auth]);
    });
  });

  async function reconnectOnce(fake: ReturnType<typeof fakeBaileysDeps>, count: number) {
    fake.sockets.at(-1)!.emit('connection.update', closeWith(DisconnectReason.connectionClosed));
    fake.fireLast();
    await fake.waitForSockets(count);
  }

  it('test_wa_version_fetch_can_be_disabled', async () => {
    await withTempDir(async (dir) => {
      const { fake } = await startClient(dir, silentLogger(), {}, false);
      await reconnectOnce(fake, 2);
      expect(fake.versionFetches()).toBe(0);
      expect(fake.versionsUsed).toEqual([undefined, undefined]); // bundled version
    });
  });

  it('test_wa_version_is_fetched_once_and_cached', async () => {
    await withTempDir(async (dir) => {
      const { fake } = await startClient(dir);
      await reconnectOnce(fake, 2);
      expect(fake.versionFetches()).toBe(1);
      expect(fake.versionsUsed).toEqual([
        [2, 3000, 1],
        [2, 3000, 1],
      ]);
    });
  });

  it('test_invalid_wa_version_falls_back_warns_and_is_fetched_again', async () => {
    await withTempDir(async (dir) => {
      const { logger, lines } = captureLogger();
      const { fake } = await startClient(dir, logger, {
        fetchVersion: () => Promise.resolve({ version: [2, 3000], isLatest: true }),
      });
      await reconnectOnce(fake, 2);
      expect(fake.versionFetches()).toBe(2);
      expect(fake.versionsUsed).toEqual([undefined, undefined]);
      expect(lines.some((line) => line.includes('"level":40') && line.includes('invalid'))).toBe(
        true,
      );
    });
  });

  it('test_failed_wa_version_fetch_uses_the_bundled_version_without_refetching', async () => {
    await withTempDir(async (dir) => {
      const { fake } = await startClient(dir, silentLogger(), {
        fetchVersion: () => Promise.resolve({ version: [2, 3000, 1], isLatest: false }),
      });
      await reconnectOnce(fake, 2);
      expect(fake.versionFetches()).toBe(1);
      expect(fake.versionsUsed).toEqual([undefined, undefined]);
    });
  });

  // WhatsApp answers an outdated client version with 405 on every connect. A gateway that runs for
  // weeks must not keep the version it fetched at start: it fetches again after a 405.
  it('test_405_close_discards_the_cached_wa_version_and_fetches_a_new_one', async () => {
    await withTempDir(async (dir) => {
      let call = 0;
      const { fake } = await startClient(dir, silentLogger(), {
        fetchVersion: () => {
          call += 1;
          return Promise.resolve({ version: [2, 3000, call], isLatest: true });
        },
      });
      fake.sockets.at(-1)!.emit('connection.update', closeWith(CONNECTION_FAILURE_CODE));
      fake.fireLast();
      await fake.waitForSockets(2);
      expect(fake.versionFetches()).toBe(2);
      expect(fake.versionsUsed).toEqual([
        [2, 3000, 1],
        [2, 3000, 2],
      ]);
    });
  });

  it('test_405_close_after_a_failed_wa_version_fetch_tries_the_fetch_again', async () => {
    await withTempDir(async (dir) => {
      let call = 0;
      const { fake } = await startClient(dir, silentLogger(), {
        fetchVersion: () => {
          call += 1;
          return Promise.resolve({ version: [2, 3000, call], isLatest: call > 1 });
        },
      });
      fake.sockets.at(-1)!.emit('connection.update', closeWith(CONNECTION_FAILURE_CODE));
      fake.fireLast();
      await fake.waitForSockets(2);
      expect(fake.versionsUsed).toEqual([undefined, [2, 3000, 2]]);
    });
  });

  it('test_405_close_warns_that_the_wa_version_may_be_outdated', async () => {
    await withTempDir(async (dir) => {
      const { logger, lines } = captureLogger();
      const { fake } = await startClient(dir, logger);
      fake.sockets.at(-1)!.emit('connection.update', closeWith(CONNECTION_FAILURE_CODE));
      await flush();
      const warned = warnings(lines).filter((line) => line.includes('WhatsApp Web version'));
      expect(warned).toHaveLength(1);
      expect(warned[0]).toContain('"code":405');
    });
  });

  it('test_405_close_with_version_fetch_disabled_does_not_fetch', async () => {
    await withTempDir(async (dir) => {
      const { fake } = await startClient(dir, silentLogger(), {}, false);
      fake.sockets.at(-1)!.emit('connection.update', closeWith(CONNECTION_FAILURE_CODE));
      fake.fireLast();
      await fake.waitForSockets(2);
      expect(fake.versionFetches()).toBe(0);
    });
  });

  async function exists(path: string): Promise<boolean> {
    return stat(path).then(
      () => true,
      () => false,
    );
  }

  it('test_old_auth_copy_is_deleted_after_the_new_session_stays_open', async () => {
    await withTempDir(async (dir) => {
      const oldCopy = join(dir, 'auth.old-1700000000000');
      await mkdir(oldCopy);
      await writeFile(join(oldCopy, 'creds.json'), 'still valid keys');
      const { fake } = await startClient(dir);
      fake.sockets[0]!.emit('connection.update', { connection: 'open' });
      fake.clock.now += STABLE_CONNECTION_MS;
      fake.fireTimer(STABLE_CONNECTION_MS);
      for (let i = 0; i < 200 && (await exists(oldCopy)); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(await exists(oldCopy)).toBe(false);
      expect(await exists(join(dir, 'auth'))).toBe(true);
    });
  });

  it('test_old_auth_copy_stays_when_the_session_drops_before_the_stability_window', async () => {
    await withTempDir(async (dir) => {
      const oldCopy = join(dir, 'auth.old-1700000000000');
      await mkdir(oldCopy);
      const { fake } = await startClient(dir);
      fake.sockets[0]!.emit('connection.update', { connection: 'open' });
      fake.clock.now += 5000;
      fake.sockets[0]!.emit('connection.update', closeWith(DisconnectReason.connectionClosed));
      expect(fake.pendingTimers().some((timer) => timer.ms === STABLE_CONNECTION_MS)).toBe(false);
      await flush();
      expect(await exists(oldCopy)).toBe(true);
    });
  });

  it('test_old_auth_copy_stays_when_the_session_is_no_longer_connected_at_the_deadline', async () => {
    await withTempDir(async (dir) => {
      const oldCopy = join(dir, 'auth.old-1700000000000');
      await mkdir(oldCopy);
      const { fake } = await startClient(dir);
      fake.sockets[0]!.emit('connection.update', { connection: 'open' });
      // The state leaves "connected" without a close event (e.g. a new pairing QR).
      fake.sockets[0]!.emit('connection.update', { qr: '2@again' });
      fake.clock.now += STABLE_CONNECTION_MS;
      fake.fireTimer(STABLE_CONNECTION_MS);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await exists(oldCopy)).toBe(true);
    });
  });

  it('test_failed_auth_swap_during_logout_reports_disconnected_and_reconnects', async () => {
    await withTempDir(async (dir) => {
      const { logger, lines } = captureLogger();
      const { client, fake, events } = await startClient(dir, logger, {
        swapAuthDir: () => Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' })),
      });
      fake.sockets[0]!.emit('connection.update', { connection: 'open' });
      const warningsBefore = warnings(lines).length;

      await expect(client.logout()).rejects.toThrow('busy');
      expect(client.snapshot()).toEqual({ state: 'disconnected', qr: null });
      expect(events.at(-1)).toEqual({ type: 'connection', state: 'disconnected' });
      expect(warnings(lines).length - warningsBefore).toBe(1);
      expect(fake.pendingTimers().map((timer) => timer.ms)).toContain(2000);

      fake.fireTimer(2000);
      await fake.waitForSockets(2); // reconnects with the session that is still in place
    });
  });

  it('test_stop_waits_for_in_flight_credential_writes', async () => {
    await withTempDir(async (dir) => {
      let releaseSave: () => void = () => undefined;
      const saveGate = new Promise<void>((resolve) => {
        releaseSave = resolve;
      });
      let writeFinished = false;
      const { client, fake } = await startClient(dir, silentLogger(), {
        saveCreds: async () => {
          await saveGate;
          writeFinished = true;
        },
      });
      fake.sockets[0]!.emit('connection.update', { connection: 'open' });
      fake.sockets[0]!.emit('creds.update', {});

      let stopped = false;
      const stopping = client.stop!().then(() => {
        stopped = true;
      });
      await flush();
      expect(stopped).toBe(false);

      releaseSave();
      await stopping;
      expect(writeFinished).toBe(true);
      expect(stopped).toBe(true);
      expect(fake.sockets[0]!.endCalls).toBe(1);
    });
  });

  it('test_concurrent_logout_calls_share_one_session_swap', async () => {
    await withTempDir(async (dir) => {
      let releaseSwap: () => void = () => undefined;
      const swapGate = new Promise<void>((resolve) => {
        releaseSwap = resolve;
      });
      let swapCalls = 0;
      const { client, fake } = await startClient(dir, silentLogger(), {
        swapAuthDir: async () => {
          swapCalls += 1;
          await swapGate;
        },
      });
      const first = fake.sockets[0]!;
      first.emit('connection.update', { connection: 'open' });

      const firstLogout = client.logout();
      const secondLogout = client.logout();
      await flush();
      expect(swapCalls).toBe(1);

      releaseSwap();
      await Promise.all([firstLogout, secondLogout]);
      await fake.waitForSockets(2);
      expect(first.logoutCalls).toBe(1);
      expect(swapCalls).toBe(1);
      expect(fake.sockets).toHaveLength(2);
    });
  });

  it('test_hung_socket_logout_times_out_and_replaces_session', async () => {
    await withTempDir(async (dir) => {
      const { logger, lines } = captureLogger();
      const { client, fake } = await startClient(dir, logger);
      const first = fake.sockets[0]!;
      first.emit('connection.update', { connection: 'open' });
      first.logoutImpl = () => new Promise<void>(() => undefined);

      const loggingOut = client.logout();
      await flush();
      expect(fake.pendingTimers().map((timer) => timer.ms)).toContain(LOGOUT_TIMEOUT_MS);

      fake.fireTimer(LOGOUT_TIMEOUT_MS);
      await loggingOut;
      await fake.waitForSockets(2);

      expect(first.endCalls).toBe(1);
      expect(warnings(lines).some((line) => line.includes('logout request timed out'))).toBe(true);
      expect(fake.sockets).toHaveLength(2);
    });
  });

  it('test_start_closes_any_previous_socket_before_opening_a_new_one', async () => {
    await withTempDir(async (dir) => {
      const { client, fake } = await startClient(dir);
      const first = fake.sockets[0]!;
      first.emit('connection.update', { connection: 'open' });

      await client.start();
      await fake.waitForSockets(2);
      expect(first.endCalls).toBe(1);
      expect(fake.sockets).toHaveLength(2);
    });
  });

  it('test_send_failure_evicts_cached_jid_so_next_send_rechecks_whatsapp', async () => {
    await withTempDir(async (dir) => {
      const { client, fake } = await startClient(dir);
      const socket = fake.sockets[0]!;
      socket.emit('connection.update', { connection: 'open' });

      await client.sendText('+6281234567890', 'first');
      expect(socket.onWhatsAppCalls).toBe(1);

      socket.sendMessageImpl = () => Promise.reject(new Error('recipient error'));
      await expect(client.sendText('+6281234567890', 'second')).rejects.toThrow('recipient error');

      socket.sendMessageImpl = undefined;
      await client.sendText('+6281234567890', 'third');
      expect(socket.onWhatsAppCalls).toBe(2);
    });
  });
});
