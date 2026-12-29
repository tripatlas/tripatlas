import type { ItineraryDay, PlaceInfo, TripData } from '../types/trip.js';
import type { DiffLine, DiffTargets, TripDiff } from './diff.js';
import type { Trip, TripSlot } from '../trip/types.js';
import { tripValuesEqual } from './merge.js';

type ReviewTrip = {
  days: Pick<ItineraryDay, 'day_no' | 'place_keys' | 'date' | 'note'>[];
  places: Pick<TripData['places'][number], 'key' | 'name'>[];
  place_infos?: Record<string, PlaceInfo>;
};

export interface ReviewImpact {
  id: string;
  kind: 'move' | 'add' | 'remove' | 'order' | 'transport' | 'other';
  days: number[];
  title: string;
  placeKey?: string;
  before?: string;
  after?: string;
  note?: string;
  targets?: DiffTargets;
}

function visits(trip: ReviewTrip) {
  const result = new Map<string, number[]>();
  for (const day of trip.days) {
    for (const key of day.place_keys) {
      if (key) result.set(key, [...(result.get(key) ?? []), day.day_no]);
    }
  }
  return result;
}

function dayTarget(day_no: number) {
  return { kind: 'day', part: 'day', day_no } as const;
}

// Compiled place_keys can collapse multiple visits on the same day.
function repeatedPlaces(trip: Trip | undefined) {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const day of trip?.days ?? []) {
    for (const step of day.steps) {
      if (seen.has(step.place)) repeated.add(step.place);
      seen.add(step.place);
    }
  }
  return repeated;
}

/** A route edit is associated only by place key, never by its displayed name. */
export function buildDraftReview(before: ReviewTrip, after: ReviewTrip, diff: TripDiff,
  source?: { before: Trip; after: Trip }) {
  const entries: ReviewImpact[] = [];
  const from = visits(before);
  const to = visits(after);
  const names = new Map([...before.places, ...after.places].map(place => [place.key, place.name]));
  const aliases = new Map<string, string[]>();
  for (const [key, name] of names) aliases.set(name, [...(aliases.get(name) ?? []), key]);
  const display = (key: string) => {
    const name = names.get(key) || key;
    const peers = aliases.get(name);
    return peers && peers.length > 1 ? `${name}（地点 ${peers.indexOf(key) + 1}）` : name;
  };
  const oldDays = new Map(before.days.map(day => [day.day_no, day]));
  const newDays = new Map(after.days.map(day => [day.day_no, day]));
  const dates = new Map([...before.days, ...after.days].map(day => [day.day_no, day.date]));
  const routeChanges = new Set<string>();
  const movedSteps = new Set<string>();
  const repeatedBefore = repeatedPlaces(source?.before);
  const repeatedAfter = repeatedPlaces(source?.after);
  for (const key of new Set([...from.keys(), ...to.keys()])) {
    const old = from.get(key) ?? [];
    const next = to.get(key) ?? [];
    if (old.length === 1 && next.length === 1 && old[0] !== next[0] &&
        !repeatedBefore.has(key) && !repeatedAfter.has(key)) {
      const a = old[0]!;
      const b = next[0]!;
      if (source) {
        const original = source.before.days[a - 1]?.steps.filter(step => step.place === key) ?? [];
        const revised = source.after.days[b - 1]?.steps.filter(step => step.place === key) ?? [];
        if (original.length === 1 && revised.length === 1 && tripValuesEqual(original[0], revised[0])) {
          movedSteps.add(original[0]!.id);
        }
      }
      const info = before.place_infos?.[key];
      const note = info?.ticket_note || info?.dress_note || oldDays.get(a)?.note;
      entries.push({ id: JSON.stringify(['move', key]), kind: 'move', days: [a, b], placeKey: key,
        title: `移动地点 · ${display(key)}`, before: `第 ${a} 天`, after: `第 ${b} 天`,
        targets: { before: dayTarget(a), after: dayTarget(b) },
        ...(note?.trim() ? { note: `请核对${info?.ticket_note || info?.dress_note ? '地点' : `第 ${a} 天`}原有备注：${note}` } : {}),
      });
      continue;
    }
    // Ignore unchanged occurrences first. Repeated keys cannot prove a move.
    for (const day of new Set([...old, ...next])) {
      const delta = next.filter(n => n === day).length - old.filter(n => n === day).length;
      if (!delta) continue;
      routeChanges.add(key);
      const added = delta > 0;
      const text = `${display(key)}${Math.abs(delta) > 1 ? ` × ${Math.abs(delta)}` : ''}`;
      entries.push({ id: JSON.stringify(['visit', day, key]), days: [day], placeKey: key,
        kind: added ? 'add' : 'remove', title: added ? '新增地点' : '移除地点',
        ...(added ? { after: text, targets: { after: dayTarget(day) } }
          : { before: text, targets: { before: dayTarget(day) } }),
      });
    }
  }

  // Compiled slot summaries repeat the moved step on both days. Suppress them
  // only if the author data proves that no independent text edit was made.
  function generatedMoveSummary(no: number, slot: TripSlot) {
    const a = source?.before.days[no - 1];
    const b = source?.after.days[no - 1];
    if (!a || !b || a.slot_overviews?.[slot] !== undefined || b.slot_overviews?.[slot] !== undefined) return false;
    if (!tripValuesEqual(a.night, b.night)) return false;
    const steps = [...a.steps, ...b.steps];
    if (!steps.some(step => step.slot === slot && movedSteps.has(step.id))) return false;
    return tripValuesEqual(a.steps.filter(step => !movedSteps.has(step.id)), b.steps.filter(step => !movedSteps.has(step.id)));
  }

  const transport = new Map<string, ReviewImpact>();
  function append(line: DiffLine, id: string, days: number[], group = '', transit = false) {
    const target = line.targets?.after ?? line.targets?.before;
    const segment = target?.kind === 'segment' ? target : null;
    if (segment) days = [segment.day_no];
    if (target?.kind === 'place') {
      days = [...new Set([...(from.get(target.key) ?? []), ...(to.get(target.key) ?? [])])];
    }
    const entry: ReviewImpact = { id, days, title: group ? `${group} · ${line.label}` : line.label,
      kind: segment || transit ? 'transport' : 'other', targets: line.targets, before: line.before, after: line.after };
    if (segment) {
      const key = JSON.stringify([segment.day_no, segment.segment_id]);
      const previous = transport.get(key);
      if (previous) {
        previous.before = [previous.before, line.before && `${line.label}：${line.before}`].filter(Boolean).join('\n');
        previous.after = [previous.after, line.after && `${line.label}：${line.after}`].filter(Boolean).join('\n');
        return;
      }
      transport.set(key, entry);
    }
    entries.push(entry);
  }
  for (const day of diff.days) {
    const no = day.day_no;
    const old = oldDays.get(no)?.place_keys ?? [];
    const next = newDays.get(no)?.place_keys ?? [];
    const shared = new Set(old.filter(key => next.includes(key)));
    // Compare only retained visits; inserting a stop is not a reorder.
    const a = old.filter(key => shared.has(key));
    const b = next.filter(key => shared.has(key));
    if (a.length === b.length && a.some((key, i) => b[i] !== key)) {
      entries.push({ id: `order:${no}`, kind: 'order', days: [no], title: '地点顺序',
        before: old.map(display).join(' → '), after: next.map(display).join(' → '),
        targets: { before: dayTarget(no), after: dayTarget(no) } });
    }
    day.lines.forEach((line, i) => {
      const target = line.targets?.after ?? line.targets?.before;
      if (!day.added && !day.removed && target?.kind === 'day' && target.part === 'day') return;
      if (target?.kind === 'day' && target.part === 'slot' &&
          (target.slot === 'morning' || target.slot === 'afternoon' || target.slot === 'evening') &&
          generatedMoveSummary(no, target.slot)) return;
      append(line, `day:${no}:${i}`, [no]);
    });
  }
  for (const section of diff.sections) {
    section.lines.forEach((line, i) => {
      const target = line.targets?.after ?? line.targets?.before;
      // A dictionary entry created/removed with the visit isn't a second route edit.
      if (section.key === 'places' && line.kind !== 'value' && target?.kind === 'place' && routeChanges.has(target.key)) return;
      append(line, `section:${section.key}:${i}`, [], section.label, section.key === 'transit_details');
    });
  }
  const days = [...new Set(entries.flatMap(entry => entry.days))].sort((a, b) => a - b);
  entries.sort((a, b) => Math.min(...a.days) - Math.min(...b.days));
  const count = (kind: ReviewImpact['kind']) => entries.filter(entry => entry.kind === kind).length;
  const places = (kind: 'add' | 'remove') => new Set(entries.filter(e => e.kind === kind).map(e => e.placeKey)).size;
  return { entries, days, dates, added: places('add'), removed: places('remove'), moved: count('move'),
    reordered: count('order'), transport: count('transport') };
}

export type DraftReviewModel = ReturnType<typeof buildDraftReview>;
