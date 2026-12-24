import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Kavalo } from "../src/app.js";
import { Tenants } from "../src/hosted/tenants.js";
import { invoke } from "../src/mcp/tools.js";

const addr = (c: string) => "0x" + c.repeat(40);

describe("invites and the public pulse", () => {
  it("counts an invite only for a real, other, active wallet and keeps the pulse free of content", async () => {
    const home = mkdtempSync(join(tmpdir(), "kavalo-pulse-"));
    const main = new Kavalo({ home, demo: true });
    const tenants = new Tenants(home, main);
    try {
      const A = addr("a"), B = addr("b"), C = addr("c"), D = addr("d");
      tenants.accountFor(A);
      const b = tenants.accountFor(B, A.toUpperCase().replace("0X", "0x"));
      expect(b.account.ref).toBe(A);
      expect(tenants.accountFor(C, C).account.ref).toBeNull(); // yourself
      expect(tenants.accountFor(D, addr("e")).account.ref).toBeNull(); // not an account
      expect(tenants.accountFor(B, C).created).toBe(false); // signing in again does not change who invited you
      expect(tenants.account(B)!.ref).toBe(A);

      // joined, but nothing done yet: not on the board
      expect(tenants.invites(A)).toEqual({ joined: 1, active: 0, rank: null });
      expect(tenants.leaderboard()).toEqual([]);

      const app = tenants.get(b.account.ws);
      await invoke("task_quick_add", { line: "Ship the board in:MOB" }, app.ctx(app.engine.ownerActor("console")));

      expect(tenants.invites(A)).toEqual({ joined: 1, active: 1, rank: 1 });
      const board = tenants.leaderboard();
      expect(board).toEqual([{ address: "", who: "0xaaaa…aaaa", invites: 1 }]);

      const p = tenants.pulse();
      expect(p.workspaces).toBe(4);
      expect(p.joined_24h).toBe(4);
      expect(p.calls).toBeGreaterThanOrEqual(1);
      expect(p.recent[0]).toMatchObject({ type: "task.created", by: "human" });
      expect(JSON.stringify(p)).not.toContain("Ship the board");

      // deleting the inviter does not leave a dangling reference
      tenants.deleteAccount(A);
      expect(tenants.account(B)!.ref).toBeNull();
    } finally {
      tenants.close();
      main.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
