interface DiffEdit {
  type: 'equal' | 'delete' | 'insert';
  line: string;
  oldLineNo?: number;
  newLineNo?: number;
}

function splitLines(text: string): string[] {
  const normalized = text.replace(/\r\n/g, '\n');
  if (normalized.length === 0) {
    return [];
  }
  const lines = normalized.split('\n');
  // Avoid spurious trailing empty element when file ends with newline
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

function computeLcsEdits(oldLines: string[], newLines: string[]): DiffEdit[] {
  const m = oldLines.length;
  const n = newLines.length;

  // Trim identical leading and trailing lines first for O(change_window) speed on large Markdown files
  let prefix = 0;
  while (prefix < m && prefix < n && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }

  let oldSuffix = m - 1;
  let newSuffix = n - 1;
  while (
    oldSuffix >= prefix &&
    newSuffix >= prefix &&
    oldLines[oldSuffix] === newLines[newSuffix]
  ) {
    oldSuffix -= 1;
    newSuffix -= 1;
  }

  const midOld = oldLines.slice(prefix, oldSuffix + 1);
  const midNew = newLines.slice(prefix, newSuffix + 1);
  const midM = midOld.length;
  const midN = midNew.length;

  const edits: DiffEdit[] = [];

  for (let i = 0; i < prefix; i += 1) {
    edits.push({
      type: 'equal',
      line: oldLines[i]!,
      oldLineNo: i + 1,
      newLineNo: i + 1,
    });
  }

  if (midM > 0 || midN > 0) {
    // Guard against quadratic blowup on extreme multi-thousand-line replacements
    if (midM * midN > 4_000_000) {
      for (let i = 0; i < midM; i += 1) {
        edits.push({
          type: 'delete',
          line: midOld[i]!,
          oldLineNo: prefix + i + 1,
        });
      }
      for (let j = 0; j < midN; j += 1) {
        edits.push({
          type: 'insert',
          line: midNew[j]!,
          newLineNo: prefix + j + 1,
        });
      }
    } else {
      const cols = midN + 1;
      const dp = new Uint32Array((midM + 1) * cols);

      for (let i = midM - 1; i >= 0; i -= 1) {
        for (let j = midN - 1; j >= 0; j -= 1) {
          if (midOld[i] === midNew[j]) {
            dp[i * cols + j] = (dp[(i + 1) * cols + (j + 1)] ?? 0) + 1;
          } else {
            const down = dp[(i + 1) * cols + j] ?? 0;
            const right = dp[i * cols + (j + 1)] ?? 0;
            dp[i * cols + j] = down >= right ? down : right;
          }
        }
      }

      let i = 0;
      let j = 0;
      while (i < midM && j < midN) {
        if (midOld[i] === midNew[j]) {
          edits.push({
            type: 'equal',
            line: midOld[i]!,
            oldLineNo: prefix + i + 1,
            newLineNo: prefix + j + 1,
          });
          i += 1;
          j += 1;
        } else if ((dp[(i + 1) * cols + j] ?? 0) >= (dp[i * cols + (j + 1)] ?? 0)) {
          edits.push({
            type: 'delete',
            line: midOld[i]!,
            oldLineNo: prefix + i + 1,
          });
          i += 1;
        } else {
          edits.push({
            type: 'insert',
            line: midNew[j]!,
            newLineNo: prefix + j + 1,
          });
          j += 1;
        }
      }

      while (i < midM) {
        edits.push({
          type: 'delete',
          line: midOld[i]!,
          oldLineNo: prefix + i + 1,
        });
        i += 1;
      }

      while (j < midN) {
        edits.push({
          type: 'insert',
          line: midNew[j]!,
          newLineNo: prefix + j + 1,
        });
        j += 1;
      }
    }
  }

  const trailingCount = m - 1 - oldSuffix;
  for (let k = 0; k < trailingCount; k += 1) {
    const oldIdx = oldSuffix + 1 + k;
    const newIdx = newSuffix + 1 + k;
    edits.push({
      type: 'equal',
      line: oldLines[oldIdx]!,
      oldLineNo: oldIdx + 1,
      newLineNo: newIdx + 1,
    });
  }

  return edits;
}

/**
 * Generates a standard Git-style Unified Diff (`--- a/<file>`, `+++ b/<file>`, `@@ ... @@`)
 * for human review on `ApprovalTicket` cards (`actionType === 'soul_edit'`).
 */
export function createUnifiedDiff(
  relativeFilePath: string,
  oldContent: string,
  newContent: string,
  contextLines: number = 3,
): string {
  const cleanPath = relativeFilePath.replace(/^\/+/, '');
  const header = `--- a/${cleanPath}\n+++ b/${cleanPath}`;

  if (oldContent.replace(/\r\n/g, '\n') === newContent.replace(/\r\n/g, '\n')) {
    return `${header}\n@@ -0,0 +0,0 @@ (no changes)`;
  }

  const oldLines = splitLines(oldContent);
  const newLines = splitLines(newContent);
  const edits = computeLcsEdits(oldLines, newLines);

  const changeIndices: number[] = [];
  for (let idx = 0; idx < edits.length; idx += 1) {
    if (edits[idx]?.type !== 'equal') {
      changeIndices.push(idx);
    }
  }

  if (changeIndices.length === 0) {
    return `${header}\n@@ -0,0 +0,0 @@ (whitespace/newline difference only)`;
  }

  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(edits.length - 1, idx + contextLines);
    const prev = hunks[hunks.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      hunks.push({ start, end });
    }
  }

  const outputLines: string[] = [header];

  for (const hunk of hunks) {
    const slice = edits.slice(hunk.start, hunk.end + 1);
    let oldCount = 0;
    let newCount = 0;
    let firstOldLine: number | undefined;
    let firstNewLine: number | undefined;

    for (const item of slice) {
      if (item.type === 'equal' || item.type === 'delete') {
        oldCount += 1;
        if (firstOldLine === undefined && item.oldLineNo !== undefined) {
          firstOldLine = item.oldLineNo;
        }
      }
      if (item.type === 'equal' || item.type === 'insert') {
        newCount += 1;
        if (firstNewLine === undefined && item.newLineNo !== undefined) {
          firstNewLine = item.newLineNo;
        }
      }
    }

    const oldStart = oldCount === 0 ? 0 : (firstOldLine ?? 1);
    const newStart = newCount === 0 ? 0 : (firstNewLine ?? 1);
    outputLines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);

    for (const item of slice) {
      if (item.type === 'equal') {
        outputLines.push(` ${item.line}`);
      } else if (item.type === 'delete') {
        outputLines.push(`-${item.line}`);
      } else {
        outputLines.push(`+${item.line}`);
      }
    }
  }

  return outputLines.join('\n');
}
