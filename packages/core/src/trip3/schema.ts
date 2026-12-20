/**
 * Trip v3 的 JSON Schema（用于结构化输出约束 + 文档）。
 * 采用非严格对象（允许模型只填需要的可选字段），必填项由服务端语义校验把牢。
 */
import {
  TRIP_V3_BUDGET_CATEGORIES,
  TRIP_V3_MEAL_SLOTS,
  TRIP_V3_MOVE_MODES,
  TRIP_V3_PLACE_TYPES,
  TRIP_V3_REMINDER_CATEGORIES,
  TRIP_V3_SLOTS,
} from './types.js';

const costSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['low', 'high'],
  properties: {
    low: { type: 'integer', minimum: 0 },
    high: { type: 'integer', minimum: 0 },
    basis: { type: 'string', enum: ['per_person', 'per_group'] },
    note: { type: 'string' },
  },
};

export const TRIP_V3_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['v', 'title', 'places', 'days'],
  properties: {
    v: { const: 3 },
    title: { type: 'string', minLength: 1 },
    summary: { type: 'array', items: { type: 'string' } },
    places: {
      type: 'object',
      additionalProperties: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'type'],
        properties: {
          name: { type: 'string' },
          type: { type: 'string', enum: [...TRIP_V3_PLACE_TYPES] },
          city: { type: 'string' },
          address: { type: 'string' },
          open_note: { type: 'string' },
          ticket: {
            type: 'object',
            additionalProperties: false,
            required: ['low', 'high'],
            properties: {
              ...(costSchema.properties as Record<string, unknown>),
              optional: { type: 'boolean' },
            },
          },
          rating: {
            type: 'object',
            additionalProperties: false,
            properties: {
              verdict: { type: 'string', enum: ['必去', '值得去', '可跳过'] },
              duration: { type: 'string' },
              evidence: { type: 'string' },
              risk: { type: 'string' },
            },
          },
          tips: {
            type: 'object',
            additionalProperties: false,
            properties: {
              dress: { type: 'string' },
              food: { type: 'string' },
              getting_there: { type: 'string' },
              note: { type: 'string' },
            },
          },
        },
      },
    },
    days: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'steps'],
        properties: {
          title: { type: 'string' },
          note: { type: 'string' },
          steps: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['place', 'do'],
              properties: {
                place: { type: 'string' },
                slot: { type: 'string', enum: [...TRIP_V3_SLOTS] },
                do: { type: 'string' },
                move: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['mode', 'how'],
                  properties: {
                    mode: { type: 'string', enum: [...TRIP_V3_MOVE_MODES] },
                    how: { type: 'string' },
                    duration_min: { type: 'integer', minimum: 1 },
                    cost: costSchema,
                    category: { type: 'string', enum: [...TRIP_V3_BUDGET_CATEGORIES] },
                    line: { type: 'string' },
                    first_last: { type: 'string' },
                    ticket_channel: { type: 'string' },
                    alert: { type: 'string' },
                  },
                },
              },
            },
          },
          meals: {
            type: 'object',
            additionalProperties: false,
            properties: Object.fromEntries(
              TRIP_V3_MEAL_SLOTS.map((slot) => [
                slot,
                {
                  type: 'object',
                  additionalProperties: false,
                  required: ['text'],
                  properties: {
                    text: { type: 'string' },
                    cost: costSchema,
                  },
                },
              ]),
            ),
          },
          night: {
            type: 'object',
            additionalProperties: false,
            required: ['area', 'cost'],
            properties: {
              area: { type: 'string' },
              hotel: { type: 'string' },
              cost: costSchema,
              reason: { type: 'string' },
              note: { type: 'string' },
            },
          },
        },
      },
    },
    reminders: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['category', 'text'],
        properties: {
          category: { type: 'string', enum: [...TRIP_V3_REMINDER_CATEGORIES] },
          text: { type: 'string' },
        },
      },
    },
    extras: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['label', 'low', 'high'],
        properties: {
          day: { type: 'integer', minimum: 1 },
          label: { type: 'string' },
          low: { type: 'integer', minimum: 0 },
          high: { type: 'integer', minimum: 0 },
          category: { type: 'string', enum: [...TRIP_V3_BUDGET_CATEGORIES] },
          note: { type: 'string' },
        },
      },
    },
  },
};
