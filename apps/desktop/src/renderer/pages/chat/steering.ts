import { t } from '../../i18n/locale.js';
import type { SteeringDelivery } from '@hi-harness/contracts';

export function steeringStatus({ receipt }: SteeringDelivery): string {
  if (receipt.status === 'accepted')
    return receipt.disposition === 'current-or-next-turn'
      ? t('desktop.steering.admitted')
      : t('desktop.steering.nativeAccepted');
  return receipt.status === 'not_supported'
    ? t('desktop.steering.unsupported')
    : t('desktop.steering.unknown');
}
