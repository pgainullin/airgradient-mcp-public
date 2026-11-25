import type { D1Migration } from "cloudflare:test";
import type { Env as AppEnv } from "../src/env";

declare global {
  namespace Cloudflare {
    interface Env extends Omit<AppEnv, "OAUTH_PROVIDER"> {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}
