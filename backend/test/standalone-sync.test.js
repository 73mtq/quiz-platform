import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { JsonQuizRepository } from "../src/repositories/JsonQuizRepository.js";
import { SqlQuizRepository } from "../src/repositories/SqlQuizRepository.js";
import { createRouter } from "../src/routes.js";
import {
  mergeStandaloneProgress,
  validateStandaloneProgressPayload,
  validateStorageKey
} from "../src/services/StandaloneProgressSync.js";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(currentDir, "../..");
const nsHtmlPath = path.join(repoRoot, "frontend/national-security.html");

async function withTempDir(fn) {
  const tmpRoot = path.join(repoRoot, ".test-tmp");
  await fs.mkdir(tmpRoot, { recursive: true });
  const dir = await fs.mkdtemp(path.join(tmpRoot, "standalone-sync-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function makeProgress(overrides = {}) {
  return {
    version: 1,
    bankHash: "bank-hash-1",
    coreHash: "core-hash-1",
    savedAt: "2026-12-18T10:00:00.000Z",
    activeCourseId: "course-ns",
    practices: {
      "course-ns": {
        roundNo: 1,
        remainingIds: ["q2", "q3"],
        answeredInRound: 1,
        correctInRound: 1,
        totalAnswered: 1,
        totalCorrect: 1,
        currentQuestionId: "q1",
        lastAnswer: {
          id: "ans-1",
          questionId: "q1",
          selectedAnswers: ["选项A"],
          correct: true,
          answeredAt: "2026-12-18T10:00:00.000Z"
        },
        mode: "all",
        count: 0,
        roundTotal: 3,
        answeredIds: ["q1"],
        historyIds: [],
        recentOperationIds: [],
        exam: {
          timeLimitMinutes: 20,
          startedAt: "",
          finishedAt: "",
          questionIds: [],
          answers: [],
          lastWrongIds: [],
          lastSummary: null
        }
      }
    },
    questionProgress: {
      q1: {
        wrongCount: 0,
        correctCount: 1,
        bookmarked: false,
        review: {
          lastAnsweredAt: "2026-12-18T10:00:00.000Z",
          lastWrongAt: "",
          lastCorrectAt: "2026-12-18T10:00:00.000Z",
          consecutiveCorrect: 1,
          masteredAt: "",
          lastSelectedAnswers: ["选项A"]
        }
      }
    },
    embeddedProgressSignature: "",
    ...overrides
  };
}

function createFakeSqlPool() {
  const tables = new Set();
  const rows = new Map();
  let locked = false;

  async function runQuery(sql, params = []) {
    const text = String(sql).trim();
    if (/^CREATE TABLE IF NOT EXISTS standalone_progress/i.test(text)) {
      tables.add("standalone_progress");
      return { rows: [] };
    }
    if (/^BEGIN$/i.test(text)) {
      locked = true;
      return { rows: [] };
    }
    if (/^COMMIT$/i.test(text) || /^ROLLBACK$/i.test(text)) {
      locked = false;
      return { rows: [] };
    }
    if (/^SELECT payload, revision, updated_at FROM standalone_progress WHERE storage_key = \$1/i.test(text)) {
      const row = rows.get(params[0]);
      return { rows: row ? [structuredClone(row)] : [] };
    }
    if (/^INSERT INTO standalone_progress/i.test(text)) {
      const [key, payloadJson] = params;
      if (rows.has(key)) return { rows: [] };
      const now = new Date();
      const row = {
        storage_key: key,
        payload: JSON.parse(payloadJson),
        revision: 1,
        updated_at: now
      };
      rows.set(key, row);
      return { rows: [{ revision: 1, updated_at: now }] };
    }
    if (/^UPDATE standalone_progress/i.test(text)) {
      const [key, payloadJson] = params;
      const existing = rows.get(key);
      if (!existing) return { rows: [] };
      existing.payload = JSON.parse(payloadJson);
      existing.revision += 1;
      existing.updated_at = new Date();
      return { rows: [{ revision: existing.revision, updated_at: existing.updated_at }] };
    }
    throw new Error(`Unexpected SQL: ${text}`);
  }

  return {
    tables,
    rows,
    isLocked: () => locked,
    async query(sql, params) {
      return runQuery(sql, params);
    },
    async connect() {
      return {
        query: runQuery,
        release() {}
      };
    },
    async end() {}
  };
}

function createJsonReq(method, pathname, body) {
  return new Promise((resolve, reject) => {
    const raw = body ? JSON.stringify(body) : "";
    const req = http.request(pathname, {
      method,
      headers: raw
        ? { "content-type": "application/json", "content-length": Buffer.byteLength(raw) }
        : {}
    }, async (res) => {
      const chunks = [];
      for await (const chunk of res) chunks.push(chunk);
      const text = Buffer.concat(chunks).toString("utf8");
      resolve({
        status: res.statusCode,
        headers: res.headers,
        json: text ? JSON.parse(text) : null
      });
    });
    req.on("error", reject);
    if (raw) req.write(raw);
    req.end();
  });
}

test("StandaloneProgressSync 校验 key、payload 并合并冲突", () => {
  assert.equal(validateStorageKey("national-security-quiz-progress-v1"), "national-security-quiz-progress-v1");
  assert.equal(validateStorageKey(" bad key "), "");
  assert.equal(validateStorageKey("../etc/passwd"), "");
  assert.equal(validateStorageKey(""), "");

  assert.throws(() => validateStandaloneProgressPayload(null), /JSON 对象/);
  assert.throws(() => validateStandaloneProgressPayload([]), /JSON 对象/);
  assert.throws(() => validateStandaloneProgressPayload({ practices: [] }), /practices/);

  const local = makeProgress({
    savedAt: "2026-12-18T10:05:00.000Z",
    questionProgress: {
      q1: {
        wrongCount: 1,
        correctCount: 1,
        bookmarked: true,
        review: {
          lastAnsweredAt: "2026-12-18T10:05:00.000Z",
          lastWrongAt: "2026-12-18T10:02:00.000Z",
          lastCorrectAt: "2026-12-18T10:05:00.000Z",
          consecutiveCorrect: 1,
          masteredAt: "",
          lastSelectedAnswers: ["A"]
        }
      },
      q2: {
        wrongCount: 0,
        correctCount: 1,
        bookmarked: false,
        review: {
          lastAnsweredAt: "2026-12-18T10:04:00.000Z",
          lastWrongAt: "",
          lastCorrectAt: "2026-12-18T10:04:00.000Z",
          consecutiveCorrect: 1,
          masteredAt: "",
          lastSelectedAnswers: ["B"]
        }
      }
    }
  });
  local.practices["course-ns"].totalAnswered = 3;
  local.practices["course-ns"].totalCorrect = 2;

  const remote = makeProgress({
    savedAt: "2026-12-18T10:03:00.000Z",
    questionProgress: {
      q1: {
        wrongCount: 2,
        correctCount: 0,
        bookmarked: false,
        review: {
          lastAnsweredAt: "2026-12-18T10:01:00.000Z",
          lastWrongAt: "2026-12-18T10:01:00.000Z",
          lastCorrectAt: "",
          consecutiveCorrect: 0,
          masteredAt: "",
          lastSelectedAnswers: ["C"]
        }
      },
      q3: {
        wrongCount: 1,
        correctCount: 0,
        bookmarked: true,
        review: {
          lastAnsweredAt: "2026-12-18T10:03:00.000Z",
          lastWrongAt: "2026-12-18T10:03:00.000Z",
          lastCorrectAt: "",
          consecutiveCorrect: 0,
          masteredAt: "",
          lastSelectedAnswers: ["D"]
        }
      }
    }
  });
  remote.practices["course-ns"].totalAnswered = 4;
  remote.practices["course-ns"].totalCorrect = 1;

  const merged = mergeStandaloneProgress(local, remote);
  assert.deepEqual(Object.keys(merged.questionProgress).sort(), ["q1", "q2", "q3"]);
  assert.equal(merged.questionProgress.q1.wrongCount, 2);
  assert.equal(merged.questionProgress.q1.correctCount, 1);
  assert.equal(merged.questionProgress.q1.bookmarked, true);
  assert.equal(merged.questionProgress.q1.review.lastAnsweredAt, "2026-12-18T10:05:00.000Z");
  assert.equal(merged.questionProgress.q1.review.lastWrongAt, "2026-12-18T10:02:00.000Z");
  assert.equal(merged.practices["course-ns"].totalAnswered, 4);
  assert.equal(merged.practices["course-ns"].totalCorrect, 2);
});

test("JsonQuizRepository 独立进度支持读取、初始化、冲突检测与 force 覆盖", async () => {
  await withTempDir(async (dir) => {
    const dataPath = path.join(dir, "quiz-data.json");
    const repo = new JsonQuizRepository(dataPath);

    const empty = await repo.getStandaloneProgress("ns-key");
    assert.deepEqual(empty, { exists: false, revision: 0, updatedAt: "", progress: null });

    const staleInit = await repo.saveStandaloneProgress("ns-key", makeProgress(), { baseRevision: 1 });
    assert.equal(staleInit.conflict, true);
    assert.equal(staleInit.exists, false);

    const init = await repo.saveStandaloneProgress("ns-key", makeProgress(), { baseRevision: 0 });
    assert.equal(init.conflict, false);
    assert.equal(init.revision, 1);

    const conflict = await repo.saveStandaloneProgress("ns-key", makeProgress({ savedAt: "2026-12-18T11:00:00.000Z" }), {
      baseRevision: 0
    });
    assert.equal(conflict.conflict, true);
    assert.equal(conflict.revision, 1);

    const updated = await repo.saveStandaloneProgress("ns-key", makeProgress({ savedAt: "2026-12-18T11:05:00.000Z" }), {
      baseRevision: 1
    });
    assert.equal(updated.conflict, false);
    assert.equal(updated.revision, 2);

    const forced = await repo.saveStandaloneProgress("ns-key", makeProgress({ savedAt: "2026-12-18T12:00:00.000Z" }), {
      baseRevision: 1,
      force: true
    });
    assert.equal(forced.conflict, false);
    assert.equal(forced.revision, 3);

    const repo2 = new JsonQuizRepository(dataPath);
    const reloaded = await repo2.getStandaloneProgress("ns-key");
    assert.equal(reloaded.exists, true);
    assert.equal(reloaded.revision, 3);
    assert.equal(reloaded.progress.savedAt, "2026-12-18T12:00:00.000Z");
  });
});

test("SqlQuizRepository 独立进度建表、读取、冲突与 force 覆盖（模拟事务）", async () => {
  const repo = new SqlQuizRepository("postgres://invalid/unused");
  const fakePool = createFakeSqlPool();
  await repo.pool.end().catch(() => {});
  repo.pool = fakePool;

  const empty = await repo.getStandaloneProgress("ns-key");
  assert.equal(fakePool.tables.has("standalone_progress"), true);
  assert.equal(empty.exists, false);

  const init = await repo.saveStandaloneProgress("ns-key", makeProgress(), { baseRevision: 0 });
  assert.equal(init.conflict, false);
  assert.equal(init.revision, 1);

  const conflict = await repo.saveStandaloneProgress("ns-key", makeProgress(), { baseRevision: 0 });
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.revision, 1);

  const updated = await repo.saveStandaloneProgress("ns-key", makeProgress({ savedAt: "2026-12-18T11:00:00.000Z" }), {
    baseRevision: 1
  });
  assert.equal(updated.conflict, false);
  assert.equal(updated.revision, 2);

  const forced = await repo.saveStandaloneProgress("ns-key", makeProgress({ savedAt: "2026-12-18T12:00:00.000Z" }), {
    baseRevision: 1,
    force: true
  });
  assert.equal(forced.conflict, false);
  assert.equal(forced.revision, 3);
  assert.equal(fakePool.isLocked(), false);
});

test("HTTP 路由 /api/standalone-progress 支持 CORS、读写、409 冲突与 400 校验", async () => {
  await withTempDir(async (dir) => {
    const repository = new JsonQuizRepository(path.join(dir, "quiz-data.json"));
    const router = createRouter({ repository, aiService: { recognizeImage: async () => ({}) } });
    const server = http.createServer((req, res) => router(req, res));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}/api/standalone-progress`;

    try {
      const opt = await createJsonReq("OPTIONS", baseUrl);
      assert.equal(opt.status, 204);
      assert.equal(opt.headers["access-control-allow-origin"], "*");

      const badGet = await createJsonReq("GET", `${baseUrl}?key=../bad`);
      assert.equal(badGet.status, 400);
      assert.equal(badGet.headers["access-control-allow-origin"], "*");

      const emptyGet = await createJsonReq("GET", `${baseUrl}?key=ns-key`);
      assert.equal(emptyGet.status, 200);
      assert.equal(emptyGet.json.exists, false);

      const badPost = await createJsonReq("POST", baseUrl, { key: "ns-key", progress: [] });
      assert.equal(badPost.status, 400);
      assert.equal(badPost.headers["access-control-allow-origin"], "*");

      const initPost = await createJsonReq("POST", baseUrl, {
        key: "ns-key",
        progress: makeProgress(),
        baseRevision: 0
      });
      assert.equal(initPost.status, 200);
      assert.equal(initPost.json.revision, 1);

      const conflictPost = await createJsonReq("POST", baseUrl, {
        key: "ns-key",
        progress: makeProgress(),
        baseRevision: 0
      });
      assert.equal(conflictPost.status, 409);
      assert.equal(conflictPost.json.revision, 1);
      assert.equal(conflictPost.headers["access-control-allow-origin"], "*");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

function createSimulatedDevice({ html, serverOrigin, initialStorage = {}, confirmResult = true }) {
  const quizDataMatch = html.match(/<script type="application\/json" id="quiz-data">([\s\S]*?)<\/script>\s*<script>([\s\S]*?)<\/script>/);
  assert.ok(quizDataMatch, "静态 HTML 中必须包含 quiz-data 与客户端脚本");
  const quizDataText = quizDataMatch[1];
  const appScript = quizDataMatch[2];

  const store = new Map(Object.entries(initialStorage));
  const localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key)
  };

  function makeClassList(el) {
    return {
      add(...tokens) {
        const set = new Set(String(el.className || "").split(/\s+/).filter(Boolean));
        tokens.forEach((t) => set.add(t));
        el.className = [...set].join(" ");
      },
      remove(...tokens) {
        const set = new Set(String(el.className || "").split(/\s+/).filter(Boolean));
        tokens.forEach((t) => set.delete(t));
        el.className = [...set].join(" ");
      },
      toggle(token, force) {
        const set = new Set(String(el.className || "").split(/\s+/).filter(Boolean));
        if (force === true) set.add(token);
        else if (force === false) set.delete(token);
        else if (set.has(token)) set.delete(token);
        else set.add(token);
        el.className = [...set].join(" ");
      },
      contains(token) {
        return String(el.className || "").split(/\s+/).filter(Boolean).includes(token);
      }
    };
  }

  function makeElement(id = "", tagName = "DIV") {
    const listeners = new Map();
    const el = {
      id,
      tagName,
      style: {},
      className: "",
      textContent: "",
      innerHTML: "",
      value: "",
      checked: false,
      disabled: false,
      dataset: {},
      isContentEditable: false,
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      click() {
        for (const fn of listeners.get("click") || []) {
          fn({ target: el, preventDefault() {} });
        }
      },
      trigger(type, eventOverrides = {}) {
        for (const fn of listeners.get(type) || []) {
          fn({ target: el, preventDefault() {}, ...eventOverrides });
        }
      },
      closest() {
        return null;
      }
    };
    el.classList = makeClassList(el);
    return el;
  }

  const elements = new Map();
  for (const match of html.matchAll(/\bid="([^"]+)"/g)) {
    const id = match[1];
    if (!elements.has(id)) elements.set(id, makeElement(id));
  }
  if (!elements.has("examTimer")) elements.set("examTimer", makeElement("examTimer"));
  elements.get("quiz-data").textContent = quizDataText;
  elements.get("practicePanel").className = "panel active";

  let answerInputs = [];
  let lastAnswerHtml = "";
  const docListeners = new Map();
  const winListeners = new Map();
  const modeRadios = ["all", "count", "wrong", "exam"].map((val) => {
    const radio = makeElement("", "INPUT");
    radio.value = val;
    return radio;
  });

  const document = {
    visibilityState: "visible",
    getElementById: (id) => elements.get(id) || null,
    querySelector(selector) {
      if (selector.startsWith("#")) return elements.get(selector.slice(1)) || null;
      const modeMatch = selector.match(/^input\[name='practiceMode'\]\[value='([^']+)'\]$/);
      if (modeMatch) return modeRadios.find((r) => r.value === modeMatch[1]) || null;
      const keyMatch = selector.match(/^input\[name='answer'\]\[data-key='([^']+)'\]$/);
      if (keyMatch) return document.querySelectorAll("input[name='answer']").find((i) => i.dataset.key === keyMatch[1]) || null;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === "input[name='practiceMode']") return modeRadios;
      if (selector === "input[name='answer']") {
        const htmlText = elements.get("quizCard").innerHTML || "";
        if (htmlText !== lastAnswerHtml) {
          lastAnswerHtml = htmlText;
          const matches = [...htmlText.matchAll(/<input\s+type="(?:radio|checkbox)"\s+name="answer"\s+value="([^"]*)"\s+data-key="([^"]*)"([^>]*)>/g)];
          answerInputs = matches.map((m) => {
            const inp = makeElement("", "INPUT");
            inp.value = m[1].replace(/&quot;/g, "\"").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;/g, "'");
            inp.dataset.key = m[2];
            inp.disabled = /\bdisabled\b/.test(m[3]);
            return inp;
          });
        }
        return answerInputs;
      }
      if (selector === ".fill-blank-input") return [];
      if (selector === ".tabs button,.panel" || selector === ".tabs button") return [];
      return [];
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    }
  };

  const timers = new Set();
  const windowObj = {
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    }
  };

  const context = {
    window: windowObj,
    document,
    localStorage,
    location: { protocol: "https:", hostname: "quiz-platform-fbxp.onrender.com" },
    navigator: {},
    fetch: (url, opts) => globalThis.fetch(new URL(url, serverOrigin).toString(), opts),
    AbortController: globalThis.AbortController,
    TextEncoder: globalThis.TextEncoder,
    confirm: () => confirmResult,
    alert: () => {},
    setTimeout: (fn, ms) => {
      const id = globalThis.setTimeout(fn, ms);
      timers.add(id);
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
      globalThis.clearTimeout(id);
    },
    setInterval: () => 0,
    clearInterval: () => {},
    console
  };

  vm.runInNewContext(appScript, context);

  return {
    store,
    elements,
    document,
    getAnswerInputs: () => document.querySelectorAll("input[name='answer']"),
    destroy() {
      for (const id of timers) globalThis.clearTimeout(id);
      timers.clear();
    }
  };
}

async function waitUntil(predicate, timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error("等待异步同步条件超时");
}

test("端到端仿真：保留电脑端现有进度并实现电脑端与手机端云同步与冲突合并", async () => {
  const html = await fs.readFile(nsHtmlPath, "utf8");
  const embeddedMatch = html.match(/<script type="application\/json" id="quiz-data">([\s\S]*?)<\/script>/);
  assert.ok(embeddedMatch);
  const embedded = JSON.parse(embeddedMatch[1]);
  const storageKey = embedded.metadata.storageKey;
  const course = embedded.courses[0];
  const q1 = course.questions[0];
  const q2 = course.questions[1];
  const q3 = course.questions[2];

  const pcInitialProgress = {
    version: 1,
    bankHash: embedded.metadata.questionBankSha256,
    coreHash: embedded.metadata.sourceQuestionCoreSha256,
    savedAt: "2026-12-18T08:00:00.000Z",
    activeCourseId: course.id,
    practices: {
      [course.id]: {
        roundNo: 1,
        remainingIds: course.questions.slice(1).map((q) => q.id),
        answeredInRound: 1,
        correctInRound: 1,
        totalAnswered: 1,
        totalCorrect: 1,
        currentQuestionId: q1.id,
        lastAnswer: {
          id: "pc-ans-1",
          questionId: q1.id,
          selectedAnswers: q1.answer,
          correct: true,
          answeredAt: "2026-12-18T08:00:00.000Z"
        },
        mode: "all",
        count: 0,
        roundTotal: course.questions.length,
        answeredIds: [q1.id],
        historyIds: [],
        recentOperationIds: [],
        exam: { timeLimitMinutes: 20, startedAt: "", finishedAt: "", questionIds: [], answers: [], lastWrongIds: [], lastSummary: null }
      }
    },
    questionProgress: {
      [q1.id]: {
        wrongCount: 0,
        correctCount: 1,
        bookmarked: true,
        review: {
          lastAnsweredAt: "2026-12-18T08:00:00.000Z",
          lastWrongAt: "",
          lastCorrectAt: "2026-12-18T08:00:00.000Z",
          consecutiveCorrect: 1,
          masteredAt: "",
          lastSelectedAnswers: q1.answer
        }
      }
    },
    embeddedProgressSignature: ""
  };

  const phoneInitialProgress = {
    version: 1,
    bankHash: embedded.metadata.questionBankSha256,
    coreHash: embedded.metadata.sourceQuestionCoreSha256,
    savedAt: "2026-12-18T07:00:00.000Z",
    activeCourseId: course.id,
    practices: {},
    questionProgress: {
      [q3.id]: {
        wrongCount: 1,
        correctCount: 0,
        bookmarked: false,
        review: {
          lastAnsweredAt: "2026-12-18T07:00:00.000Z",
          lastWrongAt: "2026-12-18T07:00:00.000Z",
          lastCorrectAt: "",
          consecutiveCorrect: 0,
          masteredAt: "",
          lastSelectedAnswers: []
        }
      }
    },
    embeddedProgressSignature: ""
  };

  await withTempDir(async (dir) => {
    const repository = new JsonQuizRepository(path.join(dir, "quiz-data.json"));
    const router = createRouter({ repository, aiService: { recognizeImage: async () => ({}) } });
    const server = http.createServer((req, res) => router(req, res));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const serverOrigin = `http://127.0.0.1:${port}`;

    let phone = null;
    let pc = null;
    let phone2 = null;
    let pcOffline = null;
    let phoneOffline = null;

    try {
      // 1. 云端为空时手机端先打开，绝不会自动把手机端进度上传到云端
      phone = createSimulatedDevice({
        html,
        serverOrigin,
        initialStorage: { [storageKey]: JSON.stringify(phoneInitialProgress) }
      });
      await waitUntil(() => phone.elements.get("syncInitBtn").style.display === "");
      const cloudAfterPhoneOpen = await repository.getStandaloneProgress(storageKey);
      assert.equal(cloudAfterPhoneOpen.exists, false);

      // 2. 电脑端打开后点击“上传本机进度到云端”，云端变为版本 1 并保留电脑端已答进度
      pc = createSimulatedDevice({
        html,
        serverOrigin,
        initialStorage: { [storageKey]: JSON.stringify(pcInitialProgress) }
      });
      await waitUntil(() => pc.elements.get("syncInitBtn").style.display === "");
      pc.elements.get("syncInitBtn").click();
      await waitUntil(async () => (await repository.getStandaloneProgress(storageKey)).revision === 1);

      const cloudRev1 = await repository.getStandaloneProgress(storageKey);
      assert.equal(cloudRev1.progress.questionProgress[q1.id].correctCount, 1);
      assert.equal(cloudRev1.progress.questionProgress[q1.id].bookmarked, true);
      assert.equal(cloudRev1.progress.questionProgress[q3.id], undefined);

      // 3. 手机端刷新后自动拉取电脑端进度，并把旧手机进度备份到 pre-sync-backup-v1
      const phoneStoreSnapshot = Object.fromEntries(phone.store);
      phone.destroy();
      phone = null;
      phone2 = createSimulatedDevice({
        html,
        serverOrigin,
        initialStorage: phoneStoreSnapshot
      });
      await waitUntil(() => {
        const meta = JSON.parse(phone2.store.get(`${storageKey}:sync-v1`) || "{}");
        return meta.syncedRevision === 1;
      });
      const syncedPhoneProgress = JSON.parse(phone2.store.get(storageKey));
      assert.equal(syncedPhoneProgress.questionProgress[q1.id].correctCount, 1);
      assert.equal(syncedPhoneProgress.questionProgress[q3.id], undefined);
      assert.ok(phone2.store.has(`${storageKey}:pre-sync-backup-v1`), "首次同步前应备份手机端原有进度");

      // 4. 电脑端继续切题并作答 q2，自动推送到版本 2；手机端刷新同步到版本 2
      pc.elements.get("nextBtn").click();
      const q2Input = pc.getAnswerInputs().find((inp) => inp.value === q2.options[0].text);
      assert.ok(q2Input);
      q2Input.checked = true;
      q2Input.trigger("change");
      pc.elements.get("submitBtn").click();
      await waitUntil(async () => (await repository.getStandaloneProgress(storageKey)).revision === 2);

      phone2.elements.get("syncRefreshBtn").click();
      await waitUntil(() => {
        const meta = JSON.parse(phone2.store.get(`${storageKey}:sync-v1`) || "{}");
        return meta.syncedRevision === 2;
      });
      const syncedPhoneRev2 = JSON.parse(phone2.store.get(storageKey));
      assert.ok(syncedPhoneRev2.questionProgress[q2.id], "手机端应同步电脑端新答的第 2 题");

      // 5. 双端在版本 2 上离线分别修改本地进度（模拟冲突），后推的一方自动合并双方记录并递增版本
      const pcStateBeforeOffline = JSON.parse(pc.store.get(storageKey));
      const pcSyncMeta = JSON.parse(pc.store.get(`${storageKey}:sync-v1`));
      const phoneStateBeforeOffline = JSON.parse(phone2.store.get(storageKey));
      const phoneSyncMeta = JSON.parse(phone2.store.get(`${storageKey}:sync-v1`));
      pc.destroy();
      phone2.destroy();
      pc = null;
      phone2 = null;

      // 电脑端直接通过 API 以版本 2 推送一题更新（升至版本 3）
      pcStateBeforeOffline.questionProgress[q3.id] = {
        wrongCount: 0,
        correctCount: 1,
        bookmarked: false,
        review: {
          lastAnsweredAt: "2026-12-18T11:00:00.000Z",
          lastWrongAt: "",
          lastCorrectAt: "2026-12-18T11:00:00.000Z",
          consecutiveCorrect: 1,
          masteredAt: "",
          lastSelectedAnswers: q3.answer
        }
      };
      pcStateBeforeOffline.savedAt = "2026-12-18T11:00:00.000Z";
      const rev3 = await repository.saveStandaloneProgress(storageKey, pcStateBeforeOffline, {
        baseRevision: pcSyncMeta.syncedRevision
      });
      assert.equal(rev3.revision, 3);

      // 手机端仍停留在 syncedRevision=2，在本地修改第 1 题收藏并触发同步（遇 409 后自动合并到版本 4）
      phoneStateBeforeOffline.questionProgress[q1.id].bookmarked = false;
      phoneStateBeforeOffline.questionProgress[q1.id].correctCount = 2;
      phoneStateBeforeOffline.questionProgress[q1.id].review.lastAnsweredAt = "2026-12-18T11:05:00.000Z";
      phoneStateBeforeOffline.savedAt = "2026-12-18T11:05:00.000Z";
      phoneOffline = createSimulatedDevice({
        html,
        serverOrigin,
        initialStorage: {
          [storageKey]: JSON.stringify(phoneStateBeforeOffline),
          [`${storageKey}:sync-v1`]: JSON.stringify({ ...phoneSyncMeta, dirty: true })
        }
      });
      await waitUntil(async () => (await repository.getStandaloneProgress(storageKey)).revision === 4);
      const cloudRev4 = await repository.getStandaloneProgress(storageKey);
      assert.equal(cloudRev4.progress.questionProgress[q1.id].correctCount, 2);
      assert.ok(cloudRev4.progress.questionProgress[q3.id], "冲突合并后必须保留电脑端作答的 q3");
    } finally {
      if (phone) phone.destroy();
      if (pc) pc.destroy();
      if (phone2) phone2.destroy();
      if (pcOffline) pcOffline.destroy();
      if (phoneOffline) phoneOffline.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
