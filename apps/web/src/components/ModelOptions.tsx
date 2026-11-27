// A model's options (reasoning effort, fast mode…) as pickers, built from T3's option descriptors.
import type { BoardView, ModelOptionValues, ModelRole, T3ModelCatalogView, T3ModelView } from '@yardmaster/shared';
import { Field } from '@/components/fields';
import { resolveModel } from '@/components/ModelSelect';
import { Select } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';

/**
 * One picker per option the model offers. A select shows T3's labels with its default marked; picking the
 * default clears the option, so only real choices are saved. A switch is on or unset.
 */
export function ModelOptionPickers({
  model,
  value,
  onChange,
  idPrefix,
}: {
  model: T3ModelView | undefined;
  value: ModelOptionValues;
  onChange: (v: ModelOptionValues) => void;
  idPrefix: string;
}) {
  const set = (id: string, v: string | boolean | undefined) => {
    const next = { ...value };
    if (v === undefined) delete next[id];
    else next[id] = v;
    onChange(next);
  };
  return (
    <>
      {model?.options.map((o) => {
        const id = `${idPrefix}-${o.id}`;
        if (o.type === 'boolean') {
          return (
            <Field key={o.id} label={o.label} htmlFor={id}>
              <Switch id={id} checked={value[o.id] === true} onCheckedChange={(on) => set(o.id, on || undefined)} />
            </Field>
          );
        }
        const def = o.choices.find((c) => c.isDefault);
        const current = typeof value[o.id] === 'string' ? (value[o.id] as string) : def?.id;
        return (
          <Field key={o.id} label={o.label} htmlFor={id}>
            <Select
              id={id}
              size="sm"
              value={current}
              placeholder="Model default"
              onValueChange={(v) => set(o.id, v === def?.id ? undefined : v)}
              options={[
                ...o.choices.map((c) => ({ value: c.id, label: c.isDefault ? `${c.label} (default)` : c.label })),
                // A saved value the model no longer offers stays visible until changed.
                ...(current && !o.choices.some((c) => c.id === current) ? [{ value: current, label: `${current} · not offered` }] : []),
              ]}
            />
          </Field>
        );
      })}
    </>
  );
}

/** Option values as short text, for read-only places: "Reasoning: High · Fast Mode". */
export function describeOptions(model: T3ModelView | undefined, value: ModelOptionValues): string[] {
  return Object.entries(value).map(([id, v]) => {
    const o = model?.options.find((x) => x.id === id);
    if (typeof v === 'boolean') return `${o?.label ?? id}${v ? '' : ': off'}`;
    return `${o?.label ?? id}: ${o?.choices.find((c) => c.id === v)?.label ?? v}`;
  });
}

/** The model a board's role runs on: its own provider and model, else the board default. */
export function roleModelOf(board: BoardView, role: ModelRole, catalog: T3ModelCatalogView | undefined) {
  const s = board.roleModels.roles[role];
  const provider = s?.provider ?? board.defaultProvider;
  return resolveModel(catalog, provider, s?.model ?? (provider === board.defaultProvider ? board.defaultModel : null));
}

/** The options a board's role runs with, as short text ("Model defaults" when it sets none). */
export function roleOptionsText(board: BoardView, role: ModelRole, catalog: T3ModelCatalogView | undefined): string {
  const own = describeOptions(roleModelOf(board, role, catalog), board.roleModels.roles[role]?.options ?? {});
  return own.length ? own.join(' · ') : 'Model defaults';
}
