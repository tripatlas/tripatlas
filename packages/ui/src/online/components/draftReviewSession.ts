import type { DraftReviewModel } from '@tripatlas/core/edit';

interface Session {
  day: string;
  currentId: string | null;
  seen: ReadonlySet<string>;
}

export const initialReviewSession: Session = { day: '', currentId: null, seen: new Set() };

export function reviewPosition(state: Session, model: DraftReviewModel) {
  const day = model.days.includes(Number(state.day)) ? state.day : '';
  const filtered = model.entries.filter(entry => !day || entry.days.includes(Number(day)));
  const index = Math.max(0, filtered.findIndex(entry => entry.id === state.currentId));
  return { day, filtered, index, current: filtered[index] };
}

export function moveReview(state: Session, model: DraftReviewModel, action: 'next' | 'previous' | { day: string }): Session {
  if (typeof action === 'object') return { ...state, day: action.day, currentId: null };
  const { filtered, index, current } = reviewPosition(state, model);
  if (!current) return state;
  if (action === 'previous') return { ...state, currentId: filtered[index - 1]?.id ?? current.id };
  return { ...state, currentId: filtered[index + 1]?.id ?? current.id, seen: new Set(state.seen).add(current.id) };
}
