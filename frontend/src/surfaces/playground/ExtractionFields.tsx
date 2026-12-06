import { Plus, Trash2 } from "lucide-react";
import { Button, Input, Select } from "@/components/ui";
import { scalarTypes, type FieldDraft } from "./extractionsApi";

const field = "block min-w-0 space-y-1 text-xs font-medium";
const fieldTypes = { ...scalarTypes, list: "List" } as const;

export function emptyField(): FieldDraft {
  return { id: crypto.randomUUID(), name: "", type: "text", items: "text", instructions: "" };
}

export function ExtractionFields({ fields, disabled, onChange }: {
  fields: FieldDraft[]; disabled: boolean; onChange: (fields: FieldDraft[]) => void;
}) {
  function update(id: string, patch: Partial<FieldDraft>) {
    onChange(fields.map((row) => row.id === id ? { ...row, ...patch } : row));
  }
  return <div className="min-w-0 space-y-2">
    <h4 className="text-sm font-semibold">Output fields</h4>
    {fields.map((row, index) => {
      const number = index + 1;
      return <fieldset key={row.id} disabled={disabled} className="min-w-0 space-y-2 border border-border p-3">
        <legend className="sr-only">Field {number}</legend>
        <div className="grid min-w-0 items-end gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,.8fr)_auto]">
          <label className={field}>Field name<Input aria-label={`Field ${number} name`} maxLength={64} required placeholder="e.g. invoice_date"
            value={row.name} onChange={(event) => update(row.id, { name: event.target.value })} /></label>
          <label className={field}>Type<Select aria-label={`Field ${number} type`} value={row.type} disabled={disabled}
            onValueChange={(value) => { if (Object.hasOwn(fieldTypes, value)) update(row.id, { type: value as FieldDraft["type"] }); }}>
            {Object.entries(fieldTypes).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
          </Select></label>
          {fields.length > 1 && <Button type="button" variant="ghost" size="sm" aria-label={`Remove field ${number}`} className="justify-self-start"
            onClick={() => onChange(fields.filter(({ id }) => id !== row.id))}><Trash2 className="size-4" aria-hidden /></Button>}
        </div>
        {row.type === "list" && <label className={`${field} max-w-xs`}>List item type
          <Select aria-label={`Field ${number} list item type`} value={row.items} disabled={disabled}
            onValueChange={(value) => { if (Object.hasOwn(scalarTypes, value)) update(row.id, { items: value as FieldDraft["items"] }); }}>
            {Object.entries(scalarTypes).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
          </Select>
          <span className="font-normal text-muted">Up to 16 items</span>
        </label>}
        <label className={field}>Instructions (optional)<Input aria-label={`Field ${number} instructions`} maxLength={256}
          placeholder="Tell the model which value to extract" value={row.instructions} onChange={(event) => update(row.id, { instructions: event.target.value })} /></label>
      </fieldset>;
    })}
    {fields.length < 16 && <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => onChange([...fields, emptyField()])}>
      <Plus className="size-4" aria-hidden /> Add field
    </Button>}
  </div>;
}
