import { RemoteAttachments } from "./attachments.js";
import { BackendRouter } from "./backend-router.js";
import { RemoteConfig } from "./config.js";
import { DshAdapter } from "./dsh-adapter.js";
import { RemoteHttpServer } from "./http-server.js";
import { OpenClawAdapter } from "./openclaw-adapter.js";
import { Outbox } from "./outbox.js";
import { FailureLimiter, PairingManager } from "./pairing.js";
import { PushService } from "./push.js";
import { registerSettingsApi } from "./settings-api.js";
import { RemoteStore } from "./store.js";
import { ThreadService } from "./thread-service.js";
import { UnreadStore } from "./unread.js";
import { log, logError, tokenFromRequest } from "./util.js";
import { WsHub } from "./ws-hub.js";

export const name = "dsh-common-remote";
export const inject = [];

const VERSION = "0.6.0";

/**
 * Cordis host entry. Everything here is deliberately best-effort: a missing
 * DSH service, a busy port, or a corrupt state file must only produce a log
 * line, never an exception that reaches the host's plugin loader.
 */
export function apply(ctx, _config = {}) {
  try {
    const store = new RemoteStore();
    const config = new RemoteConfig({ dir: store.dir, overrides: _config });
    const pairing = new PairingManager({ store });
    const limiter = new FailureLimiter({ limit: 5, windowMs: 60_000 });
    const attachments = new RemoteAttachments({ ctx, dir: store.dir });
    const unread = new UnreadStore({ dir: store.dir });
    const push = new PushService({ dir: store.dir, config, unread });
    const dshAdapter = new DshAdapter(ctx, attachments);
    const openclawAdapter = new OpenClawAdapter({ config });
    const adapter = new BackendRouter({ config, dsh: dshAdapter, openclaw: openclawAdapter });
    const outbox = new Outbox({ dir: store.dir });
    const threads = new ThreadService({ ctx, adapter, outbox, attachments, unread, config });
    openclawAdapter.onMessage = (threadId, message) => {
      try { threads.pushExternalMessage(threadId, message); } catch (error) { logError("openclaw.push", error); }
    };
    openclawAdapter.onRunState = (threadId, state) => {
      try { threads.noteExternalRunState(threadId, state); } catch (error) { logError("openclaw.runState", error); }
    };

    let httpServer;
    let wsHub;
    let stopped = false;

    const authenticate = (req) => {
      try {
        const token = tokenFromRequest(req);
        const device = store.findActiveByToken(token);
        if (device) store.touchDevice(device.id);
        return device;
      } catch (error) {
        logError("auth", error);
        return undefined;
      }
    };

    const serverStatus = () => httpServer?.status ?? {
      listening: false,
      host: "127.0.0.1",
      port: 3210,
      url: "http://127.0.0.1:3210",
      error: "not started",
    };

    let settingsRegistered = false;
    const registerSettings = () => {
      if (settingsRegistered) return;
      settingsRegistered = true;
      registerSettingsApi(ctx, {
        server: serverStatus,
        pairing,
        store,
        adapter,
        config,
        push,
        threads,
        onRevoke: (id) => {
          try { wsHub?.closeDevice(id); } catch (error) { logError("revoke.closeDevice", error); }
          try { void push.removeDevice(id); } catch (error) { logError("revoke.pushDevice", error); }
        },
        onConfig: (next) => {
          try { httpServer?.setPublicHost?.(next?.publicHost || ""); } catch (error) { logError("config.publicHost", error); }
        },
      });
    };

    const start = async () => {
      try {
        await store.load();
        await config.load();
        await attachments.start();
        await unread.load();
        await push.start();
        // Register the settings API only after the state file is loaded, so a
        // status request cannot generate a code against the default state and
        // then be overwritten by the on-disk state.
        registerSettings();
        const active = pairing.current();
        log(
          `pairing code: ${active.code} (expires ${new Date(active.expiresAt).toISOString()}); `
          + "set in DSH settings → 手机连接",
        );

        wsHub = new WsHub({
          adapter,
          threadService: threads,
          authenticateRequest: authenticate,
          findDeviceById: (id) => store.findActiveById(id),
          version: VERSION,
        });
        threads.setBroadcast((payload) => wsHub?.broadcast(payload));
        threads.setSendToThread((threadId, payload) => wsHub?.sendToThread(threadId, payload));
        threads.setForegroundCheck((threadId) => wsHub?.isThreadForeground(threadId) === true);
        threads.setNotifier((event) => push.notify(event));
        await threads.start();

        httpServer = new RemoteHttpServer({
          store,
          pairing,
          limiter,
          adapter,
          wsHub,
          attachments,
          push,
          config,
        });

        const listening = await httpServer.start();
        if (!listening) {
          logError("start", new Error("127.0.0.1:3210 is unavailable; PWA server is not listening"));
          return;
        }
        if (adapter.available()) {
          log("DSH sessionQuery adapter is available");
        } else {
          log("DSH sessionQuery adapter is unavailable; threads.list will return an error frame");
        }
      } catch (error) {
        logError("start", error);
        registerSettings();
      }
    };

    const stop = async () => {
      if (stopped) return;
      stopped = true;
      try {
        await threads.stop();
      } catch (error) {
        logError("stop.threads", error);
      }
      try {
        await attachments.stop();
      } catch (error) {
        logError("stop.attachments", error);
      }
      try {
        await unread.flush();
      } catch (error) {
        logError("stop.unread", error);
      }
      try {
        await push.save();
      } catch (error) {
        logError("stop.push", error);
      }
      try {
        if (httpServer) await httpServer.stop();
      } catch (error) {
        logError("stop.http", error);
      }
      try {
        if (wsHub) await wsHub.close();
      } catch (error) {
        logError("stop.ws", error);
      }
      try {
        await store.flush();
      } catch (error) {
        logError("stop.store", error);
      }
      log("stopped");
    };

    const dispose = () => {
      void stop().catch((error) => logError("dispose", error));
    };

    void start().catch((error) => logError("start.outer", error));

    if (typeof ctx?.effect === "function") {
      try {
        ctx.effect(() => dispose);
      } catch (error) {
        logError("ctx.effect", error);
      }
    }
    return dispose;
  } catch (error) {
    logError("apply", error);
    return () => {};
  }
}
