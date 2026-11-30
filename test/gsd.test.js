import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { gsdBasicMinutes, parseGsdCsv } from '../src/gsd.js';
import { calcRestTimeBreakdown, convertRestTimeMinutes } from '../src/calc.js';

const samplePath = fileURLToPath(new URL('../GSD_Element_NMA-BTPK-260-0070.csv', import.meta.url));

test('parses the exported GSD summary and quoted element details', async () => {
    const csv = await readFile(samplePath, 'utf8');
    const parsed = parseGsdCsv(csv);

    assert.deepEqual(parsed.summary, {
        manualTmu: 788,
        machineTmu: 494.6,
        bundleTmu: 100,
        smv: 0.8249,
    });
    assert.deepEqual(parsed.metadata, {
        gsdCode: 'NMA-BTPK-260-0070',
        mc: 'NY301-SNLS',
        rpm: '4000',
        stitch: '4.5',
    });
    assert.equal(parsed.elements.length, 23);
    assert.equal(parsed.elements[0].title, 'OBATIAN & ALIGN PART/หยิบ+จัดตำแหน่งชิ้นงาน');
    assert.match(parsed.elements[1].title, /Add part 2-handed/);
    assert.equal(parsed.elements[1].frequency, 2);
    assert.equal(parsed.elements[1].manualTmu, 138);
    const basicMinutes = gsdBasicMinutes(parsed.elements[1], 0.0005);
    assert.equal(basicMinutes, 0.069);
    assert.equal(convertRestTimeMinutes(basicMinutes, 'sec').toFixed(2), '4.14');
    const elementTotalTmu = parsed.elements.reduce((sum, element) => sum + (element.totalTmu ?? 0), 0);
    const elementTotalBasic = parsed.elements.reduce((sum, element) => sum + (gsdBasicMinutes(element, 0.0005) ?? 0), 0);
    assert.equal(elementTotalTmu.toFixed(1), '1882.6');
    assert.equal(elementTotalBasic.toFixed(4), '0.9413');

    const result = calcRestTimeBreakdown({
        ...parsed.summary,
        raPercent: 16,
        mdaPercent: 6,
        caPercent: 1,
        tmuFactor: 0.0005,
    });
    assert.equal(result.totals.smvMinutes.toFixed(4), parsed.summary.smv.toFixed(4));
});

test('rejects CSV without the GSD summary', () => {
    assert.throws(() => parseGsdCsv('not a GSD export'), /summary-missing/);
});