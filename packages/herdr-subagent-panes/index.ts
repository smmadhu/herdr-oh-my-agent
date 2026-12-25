import { env, loadConfig } from "./src/config";
import { createDeduper, EVENT_TYPES, handleEvent, type PluginEvent } from "./src/events";
import { createHerdr } from "./src/herdr";
import { log } from "./src/log";
import { Mirrors, type SessionApi } from "./src/mirrors";

// Mirrors every oh-my-openagent subagent delegation into its own Herdr pane
// or tab by attaching to the real child OpenCode session in the new pane.
// Observation only: delegation is untouched and nothing executes twice.
// Every herdr call is best-effort with a timeout, so a failure here can never
// affect a delegation.
//
//   src/config.ts   settings (files + environment)
//   src/events.ts   OpenCode events -> mirror operations
//   src/mirrors.ts  pane lifecycle: open, report state, close, recover
//   src/layout.ts   where panes go
//   src/store.ts    on-disk records used to recover after a restart
//   src/herdr.ts    herdr CLI wrapper

type PluginContext = {
  location?: { directory?: string };
  event: {
    subscribe(input: { types?: string[]; signal?: AbortSignal }): AsyncIterable<PluginEvent>;
  };
  session: SessionApi;
};

type Shared = {
  mirrors: Mirrors;
  isNew: ReturnType<typeof createDeduper>;
  announced: Set<string>;
};

// OpenCode v2 instantiates the plugin once per location in one server process.
const store = globalThis as typeof globalThis & { __herdrSubagentPanes?: Shared };

export const HerdrSubagentPanesPlugin = {
  id: "herdr.subagent-panes",
  setup(context: PluginContext) {
    if (env("HERDR_SUBAGENT_PANES") === "0") {
      log("loaded but disabled: HERDR_SUBAGENT_PANES=0");
      return;
    }
    if (!context?.event?.subscribe || !context?.session?.get) {
      log("loaded but disabled: OpenCode v2 plugin context missing event/session APIs");
      return;
    }

    const shared = (store.__herdrSubagentPanes ??= {
      mirrors: new Mirrors(createHerdr(env("HERDR_BIN_PATH") ?? "herdr")),
      isNew: createDeduper(),
      announced: new Set<string>(),
    });

    // OpenCode reloads idle locations regularly; announce each one once.
    const directory = context.location?.directory ?? process.cwd();
    if (!shared.announced.has(directory)) {
      shared.announced.add(directory);
      log(`active: dir=${directory} config=${JSON.stringify(loadConfig(directory))}`);
    }

    const detach = shared.mirrors.attach(context.session);
    const abort = new AbortController();
    const events = context.event.subscribe({ types: EVENT_TYPES, signal: abort.signal });
    void (async () => {
      try {
        for await (const event of events) {
          if (abort.signal.aborted) break;
          try {
            handleEvent(event, shared.mirrors, shared.isNew);
          } catch (error) {
            log(`event handler failed: ${String(error).slice(0, 300)}`);
          }
        }
      } catch (error) {
        if (!abort.signal.aborted) log(`event stream failed: ${String(error).slice(0, 300)}`);
      }
    })();

    return () => {
      abort.abort();
      detach();
    };
  },
};

export default HerdrSubagentPanesPlugin;
