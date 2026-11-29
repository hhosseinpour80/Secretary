import { z } from 'zod';
import { DEFAULT_TIME_BLOCK_DURATION_MS } from '../services/time.js';

export const TASK_PRIORITIES = ['low', 'medium', 'high'] as const;
export const TASK_CATEGORIES = ['work', 'personal', 'startup', 'general'] as const;
export const MEMORY_TYPES = ['memory', 'note', 'idea', 'goal'] as const;

export type TaskPriority = (typeof TASK_PRIORITIES)[number];
export type TaskCategory = (typeof TASK_CATEGORIES)[number];
export type MemoryType = (typeof MEMORY_TYPES)[number];

export interface JsonSchema {
  type: string | string[];
  description?: string;
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  required?: string[];
  enum?: string[];
  additionalProperties?: boolean;
}

const ISO_DATETIME_WITH_TIMEZONE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;

const nonEmptyText = z.string().trim().min(1);

export const isoDateTimeSchema = z
  .string()
  .refine(
    (value) => ISO_DATETIME_WITH_TIMEZONE.test(value) && !Number.isNaN(Date.parse(value)),
    'Expected a valid ISO 8601 timestamp with a timezone, e.g. 2026-10-31T14:30:00.000Z',
  )
  .transform((value) => new Date(value).toISOString());

const defaultEndAt = (startAt: string): string =>
  new Date(Date.parse(startAt) + DEFAULT_TIME_BLOCK_DURATION_MS).toISOString();

export const extractedTaskSchema = z
  .strictObject({
    title: nonEmptyText,
    priority: z.enum(TASK_PRIORITIES),
    category: z.enum(TASK_CATEGORIES),
    due_at: isoDateTimeSchema.nullable(),
    start_at: isoDateTimeSchema.nullish(),
    end_at: isoDateTimeSchema.nullish(),
  })
  .refine((task) => task.end_at == null || task.start_at != null, {
    path: ['start_at'],
    message: 'start_at is required when end_at is provided',
  })
  .refine(
    (task) =>
      task.start_at == null ||
      task.end_at == null ||
      Date.parse(task.end_at) > Date.parse(task.start_at),
    { path: ['end_at'], message: 'end_at must be greater than start_at' },
  )
  .transform((task) => {
    if (task.start_at != null) {
      return { ...task, end_at: task.end_at ?? defaultEndAt(task.start_at) };
    }

    if (task.due_at != null) {
      return {
        ...task,
        start_at: task.due_at,
        end_at: task.end_at ?? defaultEndAt(task.due_at),
      };
    }

    return task;
  });

export const extractedEventSchema = z
  .strictObject({
    title: nonEmptyText,
    start_at: isoDateTimeSchema,
    end_at: isoDateTimeSchema.nullable(),
    location: nonEmptyText.nullable(),
    category: z.enum(TASK_CATEGORIES),
  })
  .refine(
    (event) => event.end_at === null || Date.parse(event.end_at) >= Date.parse(event.start_at),
    { path: ['end_at'], message: 'end_at must be greater than or equal to start_at' },
  )
  .transform((event) => ({
    ...event,
    end_at: event.end_at ?? defaultEndAt(event.start_at),
  }));

export const extractedMemorySchema = z.strictObject({
  type: z.enum(MEMORY_TYPES),
  subject: nonEmptyText,
  content: nonEmptyText,
  tags: z.array(nonEmptyText),
});

export const extractedRuleSchema = z.strictObject({
  natural_rule: nonEmptyText,
});

export const extractedReminderSchema = z.strictObject({
  message: nonEmptyText,
  remind_at: isoDateTimeSchema,
});

export const extractionResultSchema = z.strictObject({
  tasks: z.array(extractedTaskSchema),
  events: z.array(extractedEventSchema),
  memories: z.array(extractedMemorySchema),
  rules: z.array(extractedRuleSchema),
  reminders: z.array(extractedReminderSchema),
});

export type ExtractedTask = z.infer<typeof extractedTaskSchema>;
export type ExtractedEvent = z.infer<typeof extractedEventSchema>;
export type ExtractedMemory = z.infer<typeof extractedMemorySchema>;
export type ExtractedRule = z.infer<typeof extractedRuleSchema>;
export type ExtractedReminder = z.infer<typeof extractedReminderSchema>;
export type ExtractionResult = z.infer<typeof extractionResultSchema>;

const nullableString = (description: string): JsonSchema => ({
  type: ['string', 'null'],
  description,
});

const arrayOf = (items: JsonSchema, description: string): JsonSchema => ({
  type: 'array',
  description,
  items,
});

const taskResponseSchema: JsonSchema = {
  type: 'object',
  description: 'An actionable item extracted from the capture.',
  properties: {
    title: {
      type: 'string',
      description: "Short action-oriented title in the user's original language.",
    },
    priority: {
      type: 'string',
      enum: [...TASK_PRIORITIES],
      description: 'Urgency of the task. Default to medium unless stated or implied by a rule.',
    },
    category: {
      type: 'string',
      enum: [...TASK_CATEGORIES],
      description: 'Life area of the task. Use general when no category is implied.',
    },
    due_at: nullableString(
      'UTC ISO 8601 deadline, or null when the capture gives no due date.',
    ),
    start_at: nullableString(
      'UTC ISO 8601 start of a time block for the task, or null when no time block is stated.',
    ),
    end_at: nullableString(
      'UTC ISO 8601 end of a time block. May be null when only a start time is known; the system then assumes a 60-minute block. Must be after start_at.',
    ),
  },
  required: ['title', 'priority', 'category', 'due_at', 'start_at', 'end_at'],
  additionalProperties: false,
};

const eventResponseSchema: JsonSchema = {
  type: 'object',
  description: 'A time-bound occurrence extracted from the capture.',
  properties: {
    title: {
      type: 'string',
      description: "Event title in the user's original language.",
    },
    start_at: {
      type: 'string',
      description: 'UTC ISO 8601 start timestamp. Required.',
    },
    end_at: nullableString(
      'UTC ISO 8601 end timestamp, or null when the duration is unknown. The system then assumes a 60-minute duration.',
    ),
    location: nullableString('Location of the event, or null when not stated.'),
    category: {
      type: 'string',
      enum: [...TASK_CATEGORIES],
      description: 'Life area of the event. Use general when no category is implied.',
    },
  },
  required: ['title', 'start_at', 'end_at', 'location', 'category'],
  additionalProperties: false,
};

const memoryResponseSchema: JsonSchema = {
  type: 'object',
  description: 'Durable information, a note, an idea, or a goal worth remembering.',
  properties: {
    type: {
      type: 'string',
      enum: [...MEMORY_TYPES],
      description:
        'memory for durable facts, note for reference material, idea for creative sparks, goal for desired outcomes.',
    },
    subject: {
      type: 'string',
      description: "Short label for the memory in the user's original language.",
    },
    content: {
      type: 'string',
      description: 'Faithful, concise content of the memory without invented details.',
    },
    tags: {
      type: 'array',
      items: { type: 'string' },
      description: 'Short topical tags, kept in the language used by the user.',
    },
  },
  required: ['type', 'subject', 'content', 'tags'],
  additionalProperties: false,
};

const ruleResponseSchema: JsonSchema = {
  type: 'object',
  description: 'A lasting behavioral instruction explicitly defined by the user.',
  properties: {
    natural_rule: {
      type: 'string',
      description: 'The behavioral rule as a clear standalone instruction.',
    },
  },
  required: ['natural_rule'],
  additionalProperties: false,
};

const reminderResponseSchema: JsonSchema = {
  type: 'object',
  description: 'An explicit request to be reminded at a specific time.',
  properties: {
    message: {
      type: 'string',
      description: 'What the user wants to be reminded about.',
    },
    remind_at: {
      type: 'string',
      description: 'UTC ISO 8601 timestamp at which the reminder should fire.',
    },
  },
  required: ['message', 'remind_at'],
  additionalProperties: false,
};

export const EXTRACTION_RESPONSE_SCHEMA: JsonSchema = {
  type: 'object',
  description: 'Atomic entities extracted from one raw text or voice capture.',
  properties: {
    tasks: arrayOf(taskResponseSchema, 'All actionable tasks. Empty array when none.'),
    events: arrayOf(eventResponseSchema, 'All calendar events. Empty array when none.'),
    memories: arrayOf(memoryResponseSchema, 'All durable memories. Empty array when none.'),
    rules: arrayOf(ruleResponseSchema, 'New rules explicitly defined by the user.'),
    reminders: arrayOf(reminderResponseSchema, 'Explicit reminders requested by the user.'),
  },
  required: ['tasks', 'events', 'memories', 'rules', 'reminders'],
  additionalProperties: false,
};
