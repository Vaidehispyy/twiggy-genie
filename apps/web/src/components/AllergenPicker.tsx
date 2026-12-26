"use client";

import { ALLERGEN_LABELS, ALLERGEN_OPTIONS } from "@/lib/api";

interface AllergenPickerProps {
  idPrefix: string;
  legend?: string;
  selected: string[];
  onToggle: (allergen: string) => void;
  hint?: string;
  hintId?: string;
}

/**
 * Shared accessible allergen selector built on native `<input type="checkbox">`
 * controls styled as chips. Always exposes state via both native checkbox semantics
 * and a visible checkmark so selection never relies on color alone.
 */
export function AllergenPicker({
  idPrefix,
  legend = "Food allergies",
  selected,
  onToggle,
  hint,
  hintId,
}: AllergenPickerProps) {
  return (
    <fieldset className="auth-fieldset" aria-describedby={hint && hintId ? hintId : undefined}>
      <legend className="auth-legend">{legend}</legend>
      <div className="auth-allergen-grid">
        {ALLERGEN_OPTIONS.map((item) => {
          const checked = selected.includes(item);
          const inputId = `${idPrefix}-allergen-${item}`;
          return (
            <label
              key={item}
              htmlFor={inputId}
              className={`auth-chip ${checked ? "active" : ""}`}
            >
              <input
                id={inputId}
                type="checkbox"
                className="auth-chip-input"
                checked={checked}
                onChange={() => onToggle(item)}
              />
              <span className="auth-chip-check" aria-hidden="true">
                {checked ? "✓" : ""}
              </span>
              <span>{ALLERGEN_LABELS[item]}</span>
            </label>
          );
        })}
      </div>
      {hint ? (
        <p id={hintId} className="field-hint auth-allergen-hint">
          {hint}
        </p>
      ) : null}
    </fieldset>
  );
}
