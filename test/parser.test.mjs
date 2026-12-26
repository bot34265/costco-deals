// 社團貼文解析器測試：node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parse } = require('../docs/parser.js');
const now = new Date('2026-12-26T10:00:00+08:00');

test('labeled block with code, prices and range', () => {
  const r = parse('科克蘭 衛生紙 #1157500\n原價 $649 特價 $529 省$120\n12/20~1/17', { now });
  assert.equal(r.length, 1);
  assert.deepEqual(r[0], { name: '科克蘭 衛生紙', code: '1157500', price: 529, basePrice: 649, endDate: '2027-01-17' });
});

test('arrow style on one line', () => {
  const [r] = parse('奧利奧 夾心餅乾 105公克X21入 549元→439元 至1/17', { now });
  assert.equal(r.price, 439);
  assert.equal(r.basePrice, 549);
  assert.equal(r.endDate, '2027-01-17');
  assert.equal(r.name, '奧利奧 夾心餅乾 105公克X21入');
});

test('multiple items, one per line', () => {
  const text = `🔥本週好市多特價🔥
1. 飛利浦咖啡機 EP2331 $16,499 折$3,400
2. 3M 牙線棒 950支 原價749 折150
3. 雀巢咖啡膠囊 特價$899`;
  const r = parse(text, { now });
  assert.equal(r.length, 3);
  assert.equal(r[0].price, 13099);
  assert.equal(r[0].basePrice, 16499);
  assert.equal(r[1].price, 599);
  assert.equal(r[2].price, 899);
});

test('base minus discount equals price triple', () => {
  const [r] = parse('好市多 牛排 $1,299 -$300 =$999 商品編號 123456', { now });
  assert.equal(r.code, '123456');
  assert.equal(r.price, 999);
  assert.equal(r.basePrice, 1299);
});

test('ignores chatter without product info', () => {
  assert.equal(parse('大家今天去好市多人好多喔', { now }).length, 0);
});
