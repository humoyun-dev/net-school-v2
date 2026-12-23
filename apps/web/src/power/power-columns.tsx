import type { ReactNode } from 'react';

// Chapda forma, o'ngda ro'yxat yoki tafsilot (telefonda ustma-ust).
export function PowerColumns(props: { form: ReactNode; children: ReactNode }) {
  return (
    <div className="power-columns page-split">
      <div className="min-w-0">{props.form}</div>
      <div className="min-w-0">{props.children}</div>
    </div>
  );
}
