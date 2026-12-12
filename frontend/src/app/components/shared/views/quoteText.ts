// Match the verifier's numeric punctuation even when the renderer
// splits the separator and its neighboring digits into different text runs.
function normalizedCharacter(char: string, text: string, index: number): string {
    if (/[\p{L}\p{N}\p{M}]/u.test(char)) return char.toLowerCase();
    if (/[.,\p{Pd}\u2212]/u.test(char) &&
        /\p{N}/u.test(text[index - 1] ?? "") &&
        /\p{N}/u.test(text[index + 1] ?? "")) {
        return char === "." || char === "," ? char : "-";
    }
    return "";
}

function normalizeRun(run: string, text: string, start: number, offsets?: number[]): string {
    let result = "";
    let position = 0;
    for (const char of run) {
        const normalized = normalizedCharacter(char, text, start + position);
        result += normalized;
        // Both sides use UTF-16 offsets. İ lowercases to two units.
        if (offsets) {
            for (let i = 0; i < normalized.length; i++) offsets.push(position);
        }
        position += char.length;
    }
    return result;
}

export function normalizeQuoteText(text: string): string {
    return normalizeRun(text, text, 0);
}

/** Locate segments in reading order and return offsets local to the original runs. */
export function createQuoteIndex(runs: readonly string[], exact = false) {
    const source = exact ? "" : runs.join("");
    const offsets: number[] = [];
    const starts = [0];
    let position = 0;
    const text = runs.map(run => {
        const part = exact ? run : normalizeRun(run, source, position, offsets);
        position += run.length;
        starts.push(starts[starts.length - 1] + part.length);
        return part;
    }).join("");

    function localOffset(run: number, pos: number) {
        if (pos >= starts[run + 1]) return runs[run].length;
        if (exact) return pos - starts[run];
        return offsets[pos];
    }

    return (segments: readonly string[]) => {
        const ranges: { run: number; start: number; end: number }[] = [];
        let cursor = 0;
        for (const segment of segments) {
            const pos = text.indexOf(segment, cursor);
            if (pos < 0) continue;
            cursor = pos + segment.length;

            // Binary-search the first intersecting run for each segment.
            let low = 0, high = runs.length;
            while (low < high) {
                const mid = (low + high) >>> 1;
                if (starts[mid + 1] <= pos) low = mid + 1;
                else high = mid;
            }
            for (let run = low; run < runs.length && starts[run] < cursor; run++) {
                const start = localOffset(run, Math.max(pos, starts[run]));
                const end = localOffset(run, cursor);
                if (start < end) ranges.push({ run, start, end });
            }
        }
        return ranges;
    };
}
