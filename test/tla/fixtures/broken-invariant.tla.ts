let deliveries = 0

export function replayTwice() {
  if (deliveries < 2) deliveries += 1
}

export const deliveredAtMostOnce = () => deliveries <= 1
