import { Select as BaseSelect } from '@base-ui/react/select'
import { Check, ChevronDown } from 'lucide-react'
import type { ComponentPropsWithoutRef, ReactNode } from 'react'
import { cn } from './cn.js'

interface SelectOption<Value extends string> {
  readonly value: Value
  readonly label: string
  readonly disabled?: boolean
}

interface SelectProps<Value extends string> extends Pick<
  ComponentPropsWithoutRef<'button'>,
  'id' | 'name' | 'disabled' | 'className' | 'aria-label' | 'aria-labelledby' | 'aria-describedby' | 'aria-invalid' | 'aria-required'
> {
  readonly 'data-testid'?: string
  readonly value: Value | null
  readonly onValueChange: (value: Value) => void
  readonly options: readonly SelectOption<Value>[]
  readonly placeholder?: ReactNode
  readonly required?: boolean
  readonly size?: 'sm' | 'md'
}

export function Select<Value extends string>({
  id, name, value, onValueChange, options, placeholder, required, disabled, className, size = 'sm', ...triggerProps
}: SelectProps<Value>) {
  return (
    <BaseSelect.Root<Value>
      id={id}
      name={name}
      value={value}
      onValueChange={(next) => { if (next !== null) onValueChange(next) }}
      items={options}
      disabled={disabled}
      required={required}
    >
      <BaseSelect.Trigger
        {...triggerProps}
        className={cn(
          'damiao-field inline-flex w-full min-w-0 cursor-pointer items-center justify-between gap-2 px-2.5 text-left text-xs',
          'disabled:cursor-not-allowed data-[popup-open]:not-focus-visible:border-[var(--damiao-focus-color)]',
          size === 'sm' ? 'h-8' : 'h-9',
          className,
        )}
      >
        <BaseSelect.Value placeholder={placeholder} className="truncate data-[placeholder]:text-[var(--damiao-text-muted)]" />
        <BaseSelect.Icon className="mr-0.5 shrink-0 text-[var(--damiao-text-muted)]">
          <ChevronDown size={14} strokeWidth={1.5} aria-hidden="true" />
        </BaseSelect.Icon>
      </BaseSelect.Trigger>
      <BaseSelect.Portal>
        <BaseSelect.Positioner
          align="start"
          alignItemWithTrigger={false}
          sideOffset={4}
          className="z-[60] w-max min-w-[min(var(--anchor-width),var(--available-width))] max-w-[min(26rem,var(--available-width))]"
        >
          <BaseSelect.Popup className="rounded-xl border border-[var(--damiao-border-field)] bg-[var(--damiao-bg-panel)] p-1 text-xs text-[var(--damiao-text-primary)] shadow-[var(--damiao-shadow-modal)] outline-none">
            <BaseSelect.List className="max-h-[min(16rem,max(0px,calc(var(--available-height)-10px)))] overflow-y-auto overscroll-contain">
              {options.map((option) => (
                <BaseSelect.Item
                  key={option.value}
                  value={option.value}
                  disabled={option.disabled}
                  className="flex min-h-8 cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 outline-none data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50 data-[highlighted]:bg-[var(--damiao-surface-subtle-hover)]"
                >
                  <BaseSelect.ItemText className="min-w-0 flex-1 wrap-anywhere">{option.label}</BaseSelect.ItemText>
                  <span className="grid size-3.5 shrink-0 place-items-center">
                    <BaseSelect.ItemIndicator>
                      <Check size={14} strokeWidth={1.75} aria-hidden="true" />
                    </BaseSelect.ItemIndicator>
                  </span>
                </BaseSelect.Item>
              ))}
            </BaseSelect.List>
          </BaseSelect.Popup>
        </BaseSelect.Positioner>
      </BaseSelect.Portal>
    </BaseSelect.Root>
  )
}
