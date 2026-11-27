// Regressions for OpenCode v2.4+ session_part hydration, running compaction,
// structured shell output, and strict error handling on malformed part rows.
import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { ins, makeDb, tmpRoot, v2Message, v2Part, v2Session } from "./fixtures.mjs"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const BIN = path.join(ROOT, "bin", "opencode-folio.js")

let root

function cleanEnv(extra = {}) {
  return {
    ...process.env,
    OPENCODE_DB: "",
    OPENCODE_SESSION_DB: "",
    OPENCODE_SESSION_EXPORT_DIR: "",
    XDG_DATA_HOME: "",
    XDG_CACHE_HOME: "",
    ...extra,
  }
}

function run(args, opts = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd: opts.cwd ?? root,
    env: cleanEnv(opts.env),
    encoding: "utf8",
    timeout: 30000,
  })
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" }
}

function runJson(args, opts) {
  const r = run(args, opts)
  assert.equal(r.status, 0, `expected success, got ${r.status}: ${r.stdout} | ${r.stderr}`)
  return JSON.parse(r.stdout)
}

function expectError(args, code, opts) {
  const r = run(args, opts)
  assert.equal(r.status, 1, `expected failure, got ${r.status}: ${r.stdout}`)
  const j = JSON.parse(r.stdout)
  assert.equal(j.ok, false)
  assert.equal(j.error.code, code, `unexpected error: ${r.stdout}`)
  return j
}

function outPath(name) {
  return path.join(root, "out", name)
}

before(() => {
  root = tmpRoot("folio-v2-parts-")
})

after(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe("v2 session_part hydration", () => {
  it("hydrates assistant session_part rows in ordinal order for read, search, and info", () => {
    const file = path.join(root, "v2-parts.db")
    const db = makeDb(file, { v2: true, v2Parts: true })
    v2Session(db, { id: "ses_parts", title: "Parts Session", directory: "/work/parts", timeCreated: 1000, timeUpdated: 2000, agent: "build" })
    v2Message(db, {
      id: "msg_u1",
      sessionID: "ses_parts",
      type: "user",
      seq: 1,
      timeCreated: 1100,
      data: { text: "hello parts", time: { created: 1100 } },
    })
    v2Message(db, {
      id: "msg_a1",
      sessionID: "ses_parts",
      type: "assistant",
      seq: 2,
      timeCreated: 1200,
      data: {
        agent: "build",
        model: { id: "m", providerID: "p" },
        content: [],
        time: { created: 1200, firstToken: 1210, completed: 1300 },
      },
    })
    // Insert out of ordinal order to prove explicit ORDER BY ordinal ASC.
    v2Part(db, {
      messageID: "msg_a1",
      sessionID: "ses_parts",
      ordinal: 2,
      timeCreated: 1200,
      data: { type: "text", text: "PART-BODY-NEEDLE final answer" },
    })
    v2Part(db, {
      messageID: "msg_a1",
      sessionID: "ses_parts",
      ordinal: 0,
      timeCreated: 1200,
      data: { type: "reasoning", text: "PART-REASONING-NEEDLE", time: { created: 1200, completed: 1205 } },
    })
    v2Part(db, {
      messageID: "msg_a1",
      sessionID: "ses_parts",
      ordinal: 1,
      timeCreated: 1200,
      data: {
        type: "tool",
        id: "call_part_1",
        name: "shell",
        executed: false,
        native: { trace: "native-tool-trace" },
        state: {
          status: "completed",
          input: { command: "echo part-tool" },
          content: [{ type: "text", text: "PART-TOOL-OUTPUT" }],
          metadata: { exit: 0 },
        },
        time: { created: 1200, ran: 1205, completed: 1220 },
      },
    })
    db.close()

    const info = runJson(["info", "--db", file, "--session-id", "ses_parts"])
    assert.equal(info.counts.messages, 2)
    assert.equal(info.counts.parts, 3)

    // Default body search finds part text with real content[2] locator, skips reasoning/tool.
    const bodySearch = runJson(["search", "--db", file, "PART-BODY-NEEDLE"])
    assert.equal(bodySearch.count, 1)
    assert.equal(bodySearch.hits[0].messageID, "msg_a1")
    assert.equal(bodySearch.hits[0].locator, "content[2]")

    assert.equal(runJson(["search", "--db", file, "PART-TOOL-OUTPUT"]).count, 0)
    const toolSearch = runJson(["search", "--db", file, "PART-TOOL-OUTPUT", "--include-tools"])
    assert.equal(toolSearch.count, 1)
    assert.equal(toolSearch.hits[0].locator, "content[1]")
    assert.equal(toolSearch.hits[0].callID, "call_part_1")

    const reasoningSearch = runJson(["search", "--db", file, "PART-REASONING-NEEDLE", "--include-reasoning"])
    assert.equal(reasoningSearch.count, 1)
    assert.equal(reasoningSearch.hits[0].locator, "content[0]")

    const out = outPath("v2-parts.md")
    const exported = runJson([
      "read",
      "--db",
      file,
      "--session-id",
      "ses_parts",
      "--include-tools",
      "--include-reasoning",
      "--out",
      out,
    ])
    assert.equal(exported.messages, 2)
    assert.equal(exported.blocks, 4)
    const text = fs.readFileSync(out, "utf8")
    const iReason = text.indexOf("PART-REASONING-NEEDLE")
    const iTool = text.indexOf("PART-TOOL-OUTPUT")
    const iBody = text.indexOf("PART-BODY-NEEDLE")
    assert.ok(iReason >= 0 && iTool > iReason && iBody > iTool, "parts must export in ordinal order")
    assert.ok(text.includes("locator=content[0]"))
    assert.ok(text.includes("locator=content[1]"))
    assert.ok(text.includes("locator=content[2]"))
    assert.ok(text.includes("native-tool-trace"))
  })

  it("merges session_part before legacy inline content when both coexist on one assistant row", () => {
    const file = path.join(root, "v2-mixed-parts.db")
    const db = makeDb(file, { v2: true, v2Parts: true })
    v2Session(db, { id: "ses_mixp", title: "Mixed", directory: "/work/mixp", timeCreated: 1000, timeUpdated: 2000 })
    v2Message(db, {
      id: "msg_a_mix",
      sessionID: "ses_mixp",
      type: "assistant",
      seq: 1,
      timeCreated: 1100,
      data: {
        agent: "build",
        model: { id: "m", providerID: "p" },
        content: [{ type: "text", text: "INLINE-SECOND" }],
        time: { created: 1100 },
      },
    })
    v2Part(db, {
      messageID: "msg_a_mix",
      sessionID: "ses_mixp",
      ordinal: 0,
      timeCreated: 1100,
      data: { type: "text", text: "PART-FIRST" },
    })
    // Also include a legacy inline-only assistant row with zero parts.
    v2Message(db, {
      id: "msg_a_inline",
      sessionID: "ses_mixp",
      type: "assistant",
      seq: 2,
      timeCreated: 1200,
      data: {
        agent: "build",
        model: { id: "m", providerID: "p" },
        content: [{ type: "text", text: "LEGACY-INLINE-ONLY" }],
        time: { created: 1200 },
      },
    })
    db.close()

    const out = outPath("v2-mixed-parts.md")
    runJson(["read", "--db", file, "--session-id", "ses_mixp", "--out", out])
    const text = fs.readFileSync(out, "utf8")
    assert.ok(text.indexOf("PART-FIRST") < text.indexOf("INLINE-SECOND"))
    assert.ok(text.includes("locator=content[0]"))
    assert.ok(text.includes("locator=content[1]"))
    assert.ok(text.includes("LEGACY-INLINE-ONLY"))
  })

  it("handles v2.4 running compaction and structured shell output", () => {
    const file = path.join(root, "v2-new-shapes.db")
    const db = makeDb(file, { v2: true, v2Parts: true })
    v2Session(db, { id: "ses_shapes", title: "Shapes", directory: "/work/shapes", timeCreated: 1000, timeUpdated: 2000 })
    v2Message(db, {
      id: "msg_shell_obj",
      sessionID: "ses_shapes",
      type: "shell",
      seq: 1,
      timeCreated: 1100,
      data: {
        shellID: "sh_obj",
        command: "date",
        status: "exited",
        exit: 0,
        output: { output: "STRUCTURED-SHELL-OUT", cursor: 20, size: 20, truncated: false },
        time: { created: 1100, completed: 1105 },
      },
    })
    v2Message(db, {
      id: "msg_cmp_run",
      sessionID: "ses_shapes",
      type: "compaction",
      seq: 2,
      timeCreated: 1200,
      data: {
        status: "running",
        reason: "auto",
        summary: "RUNNING-COMPACTION-TEXT",
        time: { created: 1200 },
      },
    })
    db.close()

    const foundShell = runJson(["search", "--db", file, "STRUCTURED-SHELL-OUT", "--include-tools"])
    assert.equal(foundShell.count, 1)
    assert.equal(foundShell.hits[0].locator, "record")

    const foundComp = runJson(["search", "--db", file, "RUNNING-COMPACTION-TEXT", "--include-compaction"])
    assert.equal(foundComp.count, 1)
    assert.equal(foundComp.hits[0].locator, "record")

    const out = outPath("v2-new-shapes.md")
    runJson([
      "read",
      "--db",
      file,
      "--session-id",
      "ses_shapes",
      "--include-tools",
      "--include-compaction",
      "--out",
      out,
    ])
    const text = fs.readFileSync(out, "utf8")
    assert.ok(text.includes("**output:**"))
    assert.ok(text.includes("STRUCTURED-SHELL-OUT"))
    assert.ok(text.includes("RUNNING-COMPACTION-TEXT"))
    assert.ok(text.includes("**status:**"))
  })

  it("fails explicitly on malformed session_part JSON or missing required session_part columns", () => {
    const badJsonFile = path.join(root, "v2-bad-part-json.db")
    const db1 = makeDb(badJsonFile, { v2: true, v2Parts: true })
    v2Session(db1, { id: "ses_badp", title: "BadP", directory: "/badp", timeCreated: 1, timeUpdated: 2 })
    v2Message(db1, {
      id: "msg_badp",
      sessionID: "ses_badp",
      type: "assistant",
      seq: 1,
      timeCreated: 3,
      data: { agent: "build", model: { id: "m", providerID: "p" }, content: [], time: { created: 3 } },
    })
    ins(db1, "session_part", {
      message_id: "msg_badp",
      session_id: "ses_badp",
      ordinal: 0,
      type: "text",
      call_id: null,
      time_created: 3,
      time_updated: 3,
      data: '{"type":"text","text":"ok"}\u0000CORRUPT',
    })
    db1.close()
    expectError(["read", "--db", badJsonFile, "--session-id", "ses_badp"], "E_DATA")
    expectError(["search", "--db", badJsonFile, "ok"], "E_DATA")

    const badSchemaFile = path.join(root, "v2-bad-part-schema.db")
    const db2 = makeDb(badSchemaFile, { v2: true })
    db2.exec(`CREATE TABLE "session_part" (message_id text NOT NULL, data text NOT NULL);`)
    db2.close()
    expectError(["list", "--db", badSchemaFile], "E_UNSUPPORTED_LAYOUT")
  })
})
