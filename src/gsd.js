function parseCsvRows(text) {
    const rows = [];
    let row = [];
    let field = '';
    let quoted = false;

    for (let index = 0; index < text.length; index += 1) {
        const char = text[index];
        if (quoted) {
            if (char === '"' && text[index + 1] === '"') {
                field += '"';
                index += 1;
            } else if (char === '"') {
                quoted = false;
            } else {
                field += char;
            }
        } else if (char === '"' && field.length === 0) {
            quoted = true;
        } else if (char === ',') {
            row.push(field);
            field = '';
        } else if (char === '\n' || char === '\r') {
            if (char === '\r' && text[index + 1] === '\n') index += 1;
            row.push(field);
            if (row.some(value => value.trim() !== '')) rows.push(row);
            row = [];
            field = '';
        } else {
            field += char;
        }
    }
    row.push(field);
    if (row.some(value => value.trim() !== '')) rows.push(row);
    return rows;
}

function parseNumber(value) {
    if (value === undefined || value.trim() === '') return null;
    const number = Number(value.trim());
    return Number.isFinite(number) ? number : null;
}

export function gsdBasicMinutes(element, tmuFactor) {
    if (!Number.isFinite(element?.totalTmu) || !Number.isFinite(tmuFactor) || !(tmuFactor > 0)) return null;
    return element.totalTmu * tmuFactor;
}

export function parseGsdCsv(text) {
    if (typeof text !== 'string' || text.trim() === '') throw new Error('empty');
    const rows = parseCsvRows(text.replace(/^\uFEFF/, ''));
    const summaryTitle = rows.findIndex(row => row[0]?.trim() === 'Element Summary');
    if (summaryTitle < 0) throw new Error('summary-missing');

    const metadata = { gsdCode: null, mc: null, rpm: null, stitch: null };
    const metadataKeys = new Map([
        ['GSD CODE', 'gsdCode'],
        ['MC', 'mc'],
        ['RPM', 'rpm'],
        ['STITCH', 'stitch'],
    ]);
    for (const row of rows.slice(0, summaryTitle)) {
        for (let index = 0; index + 1 < row.length; index += 2) {
            const key = metadataKeys.get(row[index].trim().toUpperCase());
            if (key) metadata[key] = row[index + 1]?.trim() || null;
        }
    }

    const summaryHeader = rows[summaryTitle + 1];
    const summaryValues = rows[summaryTitle + 2];
    if (!summaryHeader || !summaryValues) throw new Error('summary-missing');
    const summaryIndex = Object.fromEntries(summaryHeader.map((name, index) => [name.trim(), index]));
    const readSummary = name => parseNumber(summaryValues[summaryIndex[name]]);
    const summary = {
        manualTmu: readSummary('Manual TMU'),
        machineTmu: readSummary('Machine TMU'),
        bundleTmu: readSummary('Bundle TMU'),
        smv: readSummary('SMV'),
    };
    if (![summary.manualTmu, summary.machineTmu, summary.bundleTmu].every(Number.isFinite)) {
        throw new Error('summary-invalid');
    }

    const elementHeaderIndex = rows.findIndex(row => row[0]?.trim() === '#' && row.includes('Type') && row.includes('Title'));
    if (elementHeaderIndex < 0) throw new Error('elements-missing');
    const elementHeader = rows[elementHeaderIndex].map(value => value.trim());
    const column = Object.fromEntries(elementHeader.map((name, index) => [name, index]));
    const elements = rows.slice(elementHeaderIndex + 1)
        .filter(row => /^\d+$/.test(row[column['#']]?.trim() || ''))
        .map(row => ({
            number: row[column['#']].trim(),
            type: row[column.Type]?.trim() || '',
            code: row[column.Code]?.trim() || '',
            title: row[column.Title]?.trim() || '',
            description: row[column.Description]?.trim() || '',
            frequency: parseNumber(row[column.Freq]),
            manualTmu: parseNumber(row[column['Manual TMU']]),
            machineTmu: parseNumber(row[column['Machine TMU']]),
            bundleTmu: parseNumber(row[column['Bundle TMU']]),
            totalTmu: parseNumber(row[column['Total TMU']]),
        }));
    if (elements.length === 0) throw new Error('elements-missing');

    return { metadata, summary, elements };
}