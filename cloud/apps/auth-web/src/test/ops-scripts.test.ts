// The backup jobs run as root on the host. The live release's tree is the
// service user's (frameos-cloud-update unpacks it so, on purpose: a deploy key
// or a hole in the app ends at that account), so nothing root runs may source
// or execute a file of it.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const cloudRoot = resolve(process.cwd(), "../..");
const read = (path: string) => readFileSync(join(cloudRoot, path), "utf8");

let work: string | undefined;
afterEach(() => {
  if (work) rmSync(work, { force: true, recursive: true });
  work = undefined;
});

describe("the root backup jobs", () => {
  it("carry the same pg_env_from_url as the release's scripts", () => {
    const functions = (text: string) => /^pg_url_decode\(\) \{[\s\S]*?^pg_env_from_url\(\) \{[\s\S]*?^\}$/m.exec(text)?.[0];
    const shared = functions(read("scripts/lib/pg-env.sh"));
    expect(shared).toBeTruthy();
    expect(functions(read("ops/backup/pg-backup.sh"))).toBe(shared);
    expect(functions(read("ops/backup/object-store-backup.sh"))).toBe(shared);
  });

  it("run nothing out of the release tree, and still record the run", () => {
    work = mkdtempSync(join(tmpdir(), "frameos-ops-"));
    const bin = join(work, "bin");
    const lib = join(work, "release/cloud/scripts/lib");
    mkdirSync(bin);
    mkdirSync(lib, { recursive: true });
    const planted = join(work, "planted");
    writeFileSync(join(lib, "pg-env.sh"), `touch '${planted}'\npg_env_from_url() { :; }\n`);
    // rclone knows no remote, so the job fails early and records that.
    writeFileSync(join(bin, "rclone"), "#!/bin/sh\nexit 0\n");
    writeFileSync(
      join(bin, "psql"),
      `#!/bin/sh\ncat >/dev/null\nprintf '%s %s %s %s' "$PGHOST" "$PGUSER" "$PGPASSWORD" "$PGDATABASE" >'${join(work, "psql")}'\n`,
    );
    chmodSync(join(bin, "rclone"), 0o755);
    chmodSync(join(bin, "psql"), 0o755);

    const run = spawnSync("bash", [join(cloudRoot, "ops/backup/object-store-backup.sh")], {
      encoding: "utf8",
      env: {
        DATABASE_URL: "postgres://app:p%40ss@db.example:5433/cloud",
        FRAMEOS_CLOUD_RELEASE_DIR: join(work, "release"),
        PATH: `${bin}:${process.env.PATH}`,
      } as unknown as NodeJS.ProcessEnv,
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("is not configured");
    expect(existsSync(planted)).toBe(false);
    expect(readFileSync(join(work, "psql"), "utf8")).toBe("db.example app p@ss cloud");
  });
});
