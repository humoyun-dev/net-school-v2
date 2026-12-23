type Tone = 'success' | 'warning' | 'danger' | 'neutral' | 'info';

export const TARGET_TONE: Record<string, Tone> = {
  pending: 'neutral',
  sent: 'info',
  succeeded: 'success',
  failed: 'danger',
  unknown: 'warning',
  cancelled: 'neutral',
};
