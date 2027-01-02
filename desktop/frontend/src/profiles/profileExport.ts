import type { Group, Profile } from './data';

function csvCell(v: unknown): string {
  const s = String(v ?? '');
  if (/[",\r\n]/.test(s)) return `"${s.replaceAll('"', '""')}"`;
  return s;
}

export function exportProfilesCSV(profiles: Profile[], groups: Group[]): string {
  const byGroup = new Map(groups.map(g => [g.id, g.name]));
  const header = ['number', 'name', 'family', 'version', 'group', 'remark', 'favorite', 'proxyId'];
  const rows = profiles.map(p => [
    p.previewNumber ?? '',
    p.name,
    p.family,
    p.version,
    byGroup.get(p.groupId) ?? '',
    p.remark ?? '',
    p.favorite ? 'true' : 'false',
    p.proxyId ?? '',
  ]);
  return [header, ...rows].map(r => r.map(csvCell).join(',')).join('\n');
}

export function downloadTextFile(fileName: string, content: string, mime = 'text/csv;charset=utf-8') {
  if (typeof URL === 'undefined' || typeof Blob === 'undefined') return;
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(url);
}
