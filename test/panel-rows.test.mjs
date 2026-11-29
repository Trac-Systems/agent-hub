import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PANEL_ROWS_MAX, panelActions, panelViews } from '../src/page/views.mjs';

const entry = (panels) => ({ manifest: { id: 'big', mcp: { prefix: 'big' }, panels }, app: '/x', data: '/y' });
const gateway = (value) => ({ callTool: async () => ({ structuredContent: value }) });
const rows = (n) => Array.from({ length: n }, (_, i) => ({ id: i, name: 'row ' + i, actions: [{ tool: 'act', args: { i } }] }));

test('a panel never carries more than the row cap and says how many the app had', async () => {
  const panels = [
    { type: 'table', title: 'T', source: { tool: 't' } },
    { type: 'list', title: 'L', source: { tool: 'l' } },
    { type: 'timeline', title: 'Tl', source: { tool: 'tl' } },
  ];
  const big = rows(PANEL_ROWS_MAX + 500);
  const values = { t: { rows: big.map(({ actions, ...r }) => r) }, l: { items: big }, tl: big.map(r => ({ at: r.id, text: r.name })) };
  const gw = { callTool: async ({ name }) => ({ structuredContent: values[name.split('_').pop()] }) };
  const [table, list, timeline] = await panelViews(entry(panels), {}, { gateway: gw, fetch });
  assert.equal(table.data.rows.length, PANEL_ROWS_MAX);
  assert.equal(table.data.rowsTotal, PANEL_ROWS_MAX + 500);
  assert.equal(list.data.items.length, PANEL_ROWS_MAX);
  assert.equal(list.data.itemsTotal, PANEL_ROWS_MAX + 500);
  assert.equal(timeline.data.items.length, PANEL_ROWS_MAX);
  assert.equal(timeline.data.itemsTotal, PANEL_ROWS_MAX + 500);
  // Actions of rows the page never received cannot be called through the panel.
  assert.equal(panelActions([list]).length, PANEL_ROWS_MAX);
});

test('short panels pass through unchanged, without a total', async () => {
  const [table] = await panelViews(entry([{ type: 'table', title: 'T', source: { tool: 't' } }]), {}, { gateway: gateway([{ a: 1 }, { a: 2 }]), fetch });
  assert.deepEqual(table.data.rows, [{ a: 1 }, { a: 2 }]);
  assert.equal(table.data.rowsTotal, undefined);
});
