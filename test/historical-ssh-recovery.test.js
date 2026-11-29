import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { mkdtemp } from "./helpers/windows-source-fixture.js";
import { createLocalIndexWriter, openLocalIndexStore, readCommitSeq } from "../src/local-index-store.js";
import { publishHistoricalReceipts } from "../scripts/recover-historical-ssh-quota.mjs";

test("historical SSH recovery publishes once and rolls back a conflicting receipt", async () => {
  const dir = await mkdtemp(join(tmpdir(),"ssh-history-recovery-"));
  const db = openLocalIndexStore(join(dir,"index.sqlite"),{create:true});
  try {
    const salt = Buffer.alloc(32,1);
    const writer = createLocalIndexWriter(db);
    writer.begin();
    const source = writer.registerSource({sourceLocal:Buffer.alloc(32,2),path:"codex-ssh-rollout:synthetic",
      rolloutKey:"codex-ssh-rollout:synthetic",sizeBytes:100,mtimeMs:1});
    writer.commit();
    const q = {end:80,usedPercent:8,turnKey:"a".repeat(64),at:50,plan:"pro",resetAt:100};
    const item = {source:{id:source.id,file_id:null,size_bytes:100,scanned_bytes:100},
      registration:Buffer.alloc(32,3),matched:[],quota:[q]};
    const publish = (record) => publishHistoricalReceipts(db,salt,{generation:readCommitSeq(db),collected:[record]});
    assert.equal(publish(item).changedSources,1);
    assert.equal(publish(item).changedSources,0);
    const seq = readCommitSeq(db);
    assert.throws(()=>publish({...item,quota:[{...q,end:70},{...q,usedPercent:9}]}),/recovery_quota_conflict/);
    assert.equal(readCommitSeq(db),seq);
    assert.equal(db.prepare("SELECT count(*) n FROM ssh_quota_receipt").get().n,1);
    assert.equal(db.prepare("SELECT used_percent p FROM ssh_quota_receipt").get().p,8);
  } finally {db.close();await rm(dir,{recursive:true,force:true});}
});
