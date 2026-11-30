// Board settings → Models: provider, model and options per role, plus the fix-round escalation rule.
import { EMPTY_ROLE_SETTING, MODEL_ROLES, ROLE_HINTS, ROLE_LABELS, type ModelRole, type RoleModels, type RoleModelSetting } from '@yardmaster/shared';
import { TriangleAlert } from 'lucide-react';
import { useT3Models } from '@/api/settings';
import { Field, NumberInput } from '@/components/fields';
import { ModelOptionPickers } from '@/components/ModelOptions';
import { ModelSelect, modelsOf, ProviderSelect, resolveModel } from '@/components/ModelSelect';
import { Label } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';

interface Props {
  value: RoleModels;
  onChange: (v: RoleModels) => void;
  /** The board default the roles fall back to. */
  defaultProvider: string | null;
  defaultModel: string | null;
  /** Notes about settings that couldn't be applied on the last start. */
  warnings?: string[];
  mode?: 'blur' | 'change';
}

/** What a role runs when it has no provider or model of its own: the board default, then T3's. */
function effective(s: RoleModelSetting, defaultProvider: string | null, defaultModel: string | null) {
  const provider = s.provider ?? defaultProvider;
  const model = s.model ?? (provider === defaultProvider ? defaultModel : null);
  return { provider, model };
}

export function RoleModelsFields({ value, onChange, defaultProvider, defaultModel, warnings = [], mode = 'change' }: Props) {
  const catalog = useT3Models().data;
  const setRole = (role: ModelRole, patch: Partial<RoleModelSetting>) => {
    const next = { ...(value.roles[role] ?? EMPTY_ROLE_SETTING), ...patch };
    onChange({ ...value, roles: { ...value.roles, [role]: next } });
  };
  const esc = value.escalation;
  const fixer = effective(value.roles.fixer ?? EMPTY_ROLE_SETTING, defaultProvider, defaultModel);
  const fixerModel = resolveModel(catalog, fixer.provider, fixer.model);

  return (
    <div className="grid gap-3 py-3">
      <div>
        <h3 className="text-[13px] font-medium">Models</h3>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Each kind of agent can run on its own model and options. "Same as board default" uses the default provider and model above.
        </p>
      </div>
      {warnings.length > 0 && (
        <div className="flex gap-2 rounded-md border border-warning/35 bg-warning/10 p-2.5 text-xs">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-warning" />
          <ul className="grid gap-0.5">
            {warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </div>
      )}
      {MODEL_ROLES.map((role) => {
        const s = value.roles[role] ?? EMPTY_ROLE_SETTING;
        const e = effective(s, defaultProvider, defaultModel);
        const model = resolveModel(catalog, e.provider, e.model);
        const offered = catalog && modelsOf(catalog, e.provider);
        return (
          <div key={role} className="grid gap-2 rounded-md border border-border p-3">
            <div>
              <Label className="text-[13px] text-foreground">{ROLE_LABELS[role]}</Label>
              <p className="text-xs text-muted-foreground">{ROLE_HINTS[role]}</p>
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              <Field label="Provider">
                <ProviderSelect
                  mode={mode}
                  size="sm"
                  value={s.provider}
                  noneLabel="Same as board default"
                  onChange={(provider) =>
                    // Models belong to a provider: drop the one the new provider doesn't offer, and options with it.
                    setRole(role, { provider, ...(s.model ? { model: null, options: {} } : {}) })
                  }
                />
              </Field>
              <Field label="Model">
                <ModelSelect
                  mode={mode}
                  size="sm"
                  provider={e.provider}
                  value={s.model}
                  noneLabel={s.provider ? 'Provider default' : 'Same as board default'}
                  onChange={(m) => setRole(role, { model: m, options: {} })}
                />
              </Field>
              {offered && (
                <ModelOptionPickers
                  idPrefix={`rm-${role}`}
                  model={model}
                  value={s.options}
                  onChange={(options) => setRole(role, { options })}
                />
              )}
            </div>
          </div>
        );
      })}
      <div className="grid gap-2 rounded-md border border-border p-3">
        <div className="flex items-start justify-between gap-6">
          <div>
            <Label htmlFor="rm-escalation" className="text-[13px] text-foreground">
              Escalate fix rounds
            </Label>
            <p className="text-xs text-muted-foreground">
              Later fix rounds can run with stronger options, for example more reasoning. They are set on the task's thread before the fix is sent.
            </p>
          </div>
          <Switch
            id="rm-escalation"
            checked={!!esc}
            onCheckedChange={(on) => onChange({ ...value, escalation: on ? { fromFixRound: 2, options: {} } : null })}
            className="mt-0.5"
          />
        </div>
        {esc && (
          <div className="grid gap-2 sm:grid-cols-2">
            <Field label="From fix round">
              <NumberInput
                value={esc.fromFixRound}
                min={1}
                max={10}
                mode={mode}
                onCommit={(fromFixRound) => onChange({ ...value, escalation: { ...esc, fromFixRound } })}
              />
            </Field>
            <ModelOptionPickers
              idPrefix="rm-esc"
              model={fixerModel}
              value={esc.options}
              onChange={(options) => onChange({ ...value, escalation: { ...esc, options } })}
            />
            {!fixerModel?.options.length && <p className="text-xs text-muted-foreground sm:col-span-2">The fixer's model has no options to change.</p>}
          </div>
        )}
      </div>
    </div>
  );
}
