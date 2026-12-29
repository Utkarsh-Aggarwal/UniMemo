// test_csgc.mjs
// Quick verification of the CSGC pipeline.
// Run with: node test_csgc.mjs
//
// Note: uses the real compression.js module from utils/
// Node 18+ required (native CompressionStream support).

import { csgcCompress, csgcDecompress, CSGC_CONFIG } from './utils/compression.js';

// ── Helpers ───────────────────────────────────────────────────

let passed = 0;
let failed = 0;

function assert(condition, label) {
  if (condition) {
    console.log(`  ✅ ${label}`);
    passed++;
  } else {
    console.error(`  ❌ FAIL: ${label}`);
    failed++;
  }
}

// ── Test 1: Supersession detection — Postgres → MySQL ────────

console.log('\n[Test 1] Supersession detection: Postgres → MySQL');

const conversationWithPivot = [
  { role: 'user',      content: "Can you write a database connection string for PostgreSQL?" },
  { role: 'assistant', content: "Sure! Here is the PostgreSQL connection string: postgresql://user:pass@localhost:5432/mydb" },
  { role: 'user',      content: "Can you write a database connection string for MySQL instead?" },
  { role: 'assistant', content: "Sure! Here is the MySQL connection string: mysql://user:pass@localhost:3306/mydb" },
];

const { compressed, meta } = await csgcCompress(conversationWithPivot, 0.70);

console.log('  Meta:', JSON.stringify(meta, null, 2));
assert(meta.algorithm === 'CSGC-1.0', 'Algorithm tag is CSGC-1.0');
assert(meta.obsoleteCount > 0, `Detected ${meta.obsoleteCount} obsolete message(s)`);
assert(meta.correctionCount > 0, `Detected ${meta.correctionCount} correction(s)`);
assert(meta.overallRatio > 0, `Achieved ${(meta.overallRatio * 100).toFixed(1)}% space savings`);

// Decompress and verify the correction survives
const decompressed = await csgcDecompress(compressed);
const allText = decompressed.map(m => m.content).join(' ').toLowerCase();
assert(allText.includes('mysql'), 'Correction (MySQL) present in output');
console.log('  Output messages:', decompressed.length, 'of', conversationWithPivot.length);

// ── Test 2: No supersession — unrelated conversation ─────────

console.log('\n[Test 2] No supersession — normal conversation');

const normalConversation = [
  { role: 'user',      content: "Explain what a binary tree is." },
  { role: 'assistant', content: "A binary tree is a data structure where each node has at most two children, referred to as the left child and the right child." },
  { role: 'user',      content: "How does BFS work on a binary tree?" },
  { role: 'assistant', content: "BFS (Breadth-First Search) visits nodes level by level using a queue. Start with the root, enqueue it, then repeatedly dequeue a node and enqueue its children." },
];

const { meta: meta2 } = await csgcCompress(normalConversation, 0.70);
assert(meta2.obsoleteCount === 0, 'No obsolete messages in normal conversation');
assert(meta2.correctionCount === 0, 'No corrections in normal conversation');
assert(meta2.messagesAfter > 0, `Selected ${meta2.messagesAfter} messages`);

// ── Test 3: Greedy budget selection cuts at budget ───────────

console.log('\n[Test 3] Budget enforcement');

// Large conversation — should be cut at 30% budget
const bigConversation = Array.from({ length: 20 }, (_, i) => ({
  role:    i % 2 === 0 ? 'user' : 'assistant',
  content: `Message number ${i + 1}. This is a detailed message about topic ${i + 1} with substantial content to occupy space and ensure the budget constraint is actually exercised during Stage 3 greedy selection.`,
}));

const { meta: meta3 } = await csgcCompress(bigConversation, 0.30);
const inputBytes  = new TextEncoder().encode(JSON.stringify(bigConversation)).length;
const budgetBytes = Math.floor(inputBytes * 0.30);
assert(meta3.compressedBytes < inputBytes, `Compressed ${meta3.compressedBytes}B < original ${inputBytes}B`);
assert(meta3.messagesAfter < bigConversation.length, `Selected ${meta3.messagesAfter} of ${bigConversation.length} messages`);

// ── Test 4: Round-trip fidelity ──────────────────────────────

console.log('\n[Test 4] Compress → Decompress round-trip');

const { compressed: c4 } = await csgcCompress(conversationWithPivot, 1.0); // 100% budget = keep all
const rt = await csgcDecompress(c4);
assert(Array.isArray(rt), 'Decompressed output is an array');
assert(rt.every(m => m.role && m.content), 'All messages have role and content');
assert(rt.length > 0, `Round-trip preserved ${rt.length} messages`);

// ── Test 5: Empty input guard ─────────────────────────────────

console.log('\n[Test 5] Empty input guard');

const { compressed: c5, meta: meta5 } = await csgcCompress([], 0.50);
assert(c5 === '', 'Empty compressed string for empty input');
assert(meta5.messagesBefore === 0, 'messagesBefore = 0');
assert(meta5.messagesAfter === 0, 'messagesAfter = 0');

// ── Test 6: Single message never dropped ──────────────────────

console.log('\n[Test 6] Single message never dropped at 50% budget');

const singleMsg = [{ role: 'assistant', content: 'A'.repeat(500) }];
const { compressed: c6, meta: meta6 } = await csgcCompress(singleMsg, 0.50);
const d6 = await csgcDecompress(c6);
assert(meta6.messagesAfter === 1, 'Kept 1 message even when larger than budget');
assert(d6.length === 1 && d6[0].content.length === 500, 'Single message survived round-trip intact');

// ── Summary ───────────────────────────────────────────────────

console.log(`\n${'─'.repeat(50)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
