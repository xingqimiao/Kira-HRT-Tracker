import { decompressData } from '../../../logic';
import { detectForeignFormat, type ForeignSource } from './foreignImport';

type ParsedBackupImport =
    | { kind: 'unreadable' }
    | { kind: 'featherline'; bytes: Uint8Array }
    | { kind: 'encrypted'; text: string }
    | { kind: 'plaintext'; parsed: unknown; source: ForeignSource | null };

export async function parseBackupImport(input: string | ArrayBuffer): Promise<ParsedBackupImport> {
    const detection = detectForeignFormat(input);
    if (detection.source === 'featherline' && detection.bytes) {
        return { kind: 'featherline', bytes: detection.bytes };
    }
    if (detection.problem === 'unreadable') {
        return { kind: 'unreadable' };
    }

    let parsed = detection.parsed;
    if (isRecord(parsed) && typeof parsed.c === 'string') {
        parsed = JSON.parse(await decompressData(parsed.c));
    }
    if (isRecord(parsed) && parsed.encrypted && parsed.iv && parsed.salt && parsed.data) {
        return { kind: 'encrypted', text: JSON.stringify(parsed) };
    }

    // A compressed envelope can hide the format marker until it is unpacked.
    const source = detection.source ?? detectForeignFormat(JSON.stringify(parsed)).source;
    return { kind: 'plaintext', parsed, source };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object';
}
