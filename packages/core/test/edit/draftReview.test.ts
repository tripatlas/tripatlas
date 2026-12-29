import { describe, expect, it } from 'vitest';
import { buildDraftReview, diffTrips } from '../../src/edit/index.js';
import type { Trip } from '../../src/trip/types.js';

function fixture() {
  return {
    days: Array.from({ length: 9 }, (_, i) => ({
      day_no: i + 1, date: `2031-05-0${i + 1}`, title: '', note: i === 2 ? '提前预约' : '',
      place_keys: i === 2 ? ['east'] : i === 8 ? ['west'] : [] as string[],
    })),
    places: [{ key: 'east', name: '望云台' }, { key: 'west', name: '望云台' }],
  };
}

describe('draft route review', () => {
  it('only folds generated slot text with an unchanged step; repeated author visits are ambiguous', () => {
    const before = fixture();
    const after = structuredClone(before);
    after.days[2]!.place_keys = [];
    after.days[8]!.place_keys.push('east');
    Object.assign(before.days[2]!, { slots: { morning: '看日出' } });
    Object.assign(after.days[8]!, { slots: { morning: '看日出' } });
    const original: Trip = { v: 1, title: '', places: {}, days: before.days.map(day => ({
      title: '', steps: day.place_keys.map(place => ({ id: place, place, slot: 'morning', do: '看日出' })),
    })) };
    const revised = structuredClone(original);
    revised.days[8]!.steps.push(revised.days[2]!.steps.pop()!);
    const review = () => buildDraftReview(before, after, diffTrips(before, after), { before: original, after: revised });
    expect(review().entries).toHaveLength(1);
    revised.days[8]!.slot_overviews = { morning: '看日出' };
    expect(review().entries).toHaveLength(2);
    original.days[2]!.steps.push({ id: 'another', place: 'east', do: '看日落' });
    expect(review().moved).toBe(0);
    expect(review().entries.some(entry => entry.note)).toBe(false);
  });

  it('counts the D3 → D9 move once, preserving a separate title and both jump targets', () => {
    const before = fixture();
    const after = structuredClone(before);
    after.days[2]!.place_keys = [];
    after.days[8]!.place_keys.push('east');
    after.days[8]!.title = '山顶日落';
    const diff = diffTrips(before, after);
    diff.days.flatMap(d => d.lines).forEach(line => { line.label = 'translated'; });
    const result = buildDraftReview(before, after, diff);
    expect(result).toMatchObject({ days: [3, 9], moved: 1, added: 0, removed: 0 });
    expect(result.entries).toHaveLength(2);
    expect(result.entries[0]).toMatchObject({ kind: 'move', placeKey: 'east', days: [3, 9],
      targets: { before: { day_no: 3 }, after: { day_no: 9 } }, note: expect.stringContaining('提前预约') });
    expect(result.entries[1]).toMatchObject({ kind: 'other', after: '山顶日落' });
  });

  it('does not pair repeated keys or same-name replacements and counts multiple stops', () => {
    const before = fixture();
    before.days[1]!.place_keys = ['east'];
    const after = structuredClone(before);
    after.days[2]!.place_keys = [];
    after.days[8]!.place_keys.push('east', 'park', 'lake');
    after.places.push({ key: 'park', name: '公园' }, { key: 'lake', name: '湖' });
    const result = buildDraftReview(before, after, diffTrips(before, after));
    expect(result).toMatchObject({ moved: 0, added: 3, removed: 1, days: [3, 9] });
    expect(result.entries).toHaveLength(4);
    expect(result.entries.some(e => e.note)).toBe(false);
    after.places = before.places;
    after.days[8]!.place_keys = ['west'];
    after.days[2]!.place_keys = ['west'];
    const replacement = buildDraftReview(before, after, diffTrips(before, after));
    expect(replacement.entries.map(e => e.placeKey)).toEqual(['east', 'west']);
    expect(replacement.entries[0]!.before).not.toEqual(replacement.entries[1]!.after);
  });

  it('retains reorder with insertion and groups changes on one transport segment', () => {
    const before = { ...fixture(), segments: [{ day_no: 9, id: 's1', from_key: 'west', to_key: 'lake', mode: 'air', how: 'flight' }] };
    before.days[8]!.place_keys.push('lake');
    const after = structuredClone(before);
    after.days[8]!.place_keys = ['lake', 'park', 'west'];
    after.segments[0]!.mode = 'road';
    after.segments[0]!.how = 'bus';
    const result = buildDraftReview(before, after, diffTrips(before, after));
    expect(result).toMatchObject({ reordered: 1, added: 1, transport: 1, days: [9] });
    expect(result.entries).toHaveLength(3);
    expect(result.entries.find(e => e.kind === 'transport')?.after).toContain('bus');
  });
});
