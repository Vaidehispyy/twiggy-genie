import type { Ref } from "react";

interface BudgetFieldProps {
  id: string;
  inputRef: Ref<HTMLInputElement>;
  value: string;
  onChange: (value: string) => void;
  error?: string | null;
}

// Both forms use noValidate so they can focus and describe errors inline.
export function budgetValidationError(input: HTMLInputElement | null) {
  if (!input || input.validity.valid) return undefined;
  if (input.validity.rangeOverflow) return "Enter ₹21,474,836.47 or less.";
  return "Enter a positive amount with up to two decimal places, or leave it blank.";
}

export function BudgetField({ id, inputRef, value, onChange, error }: BudgetFieldProps) {
  return (
    <div>
      <label htmlFor={id}>
        Default budget (in rupees) <span className="auth-opt">(optional)</span>
      </label>
      <span className="budget-field">
        <span className="budget-prefix" aria-hidden="true">₹</span>
        <input
          ref={inputRef}
          id={id}
          type="number"
          inputMode="decimal"
          min="0.01"
          step="0.01"
          max="21474836.47"
          aria-invalid={Boolean(error)}
          aria-describedby={error ? `${id}-hint ${id}-error` : `${id}-hint`}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="500"
        />
      </span>
      <span id={`${id}-hint`} className="field-hint">
        We’ll let you know when your cart goes above this amount.
      </span>
      {error ? <span id={`${id}-error`} className="field-error">{error}</span> : null}
    </div>
  );
}
