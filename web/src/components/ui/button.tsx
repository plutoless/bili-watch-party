import { cva } from 'class-variance-authority';
import type { VariantProps } from 'class-variance-authority';
import type { ComponentProps } from 'react';
import { cn } from '../../lib/utils';

const buttonVariants = cva('min-h-11', {
  variants: {
    variant: { default: '', text: 'text-button' },
  },
  defaultVariants: { variant: 'default' },
});

export function Button({ type = 'button', variant, className, ...props }:
  ComponentProps<'button'> & VariantProps<typeof buttonVariants>) {
  return <button data-slot="button" type={type} className={cn(buttonVariants({ variant }), className)} {...props} />;
}
