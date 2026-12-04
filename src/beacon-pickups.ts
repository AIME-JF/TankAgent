import type { ArenaFrame, BeaconBenefit } from "../shared/protocol.js";

interface Pickup {
  benefit: BeaconBenefit;
  pickerId?: number;
}

// Broadcast frames repeat recent pickups. Seed the first snapshot silently when entering a timeline.
export class BeaconPickups {
  private initialized = false;
  private readonly seen = new Set<number>();
  private legacy?: Pickup & { round: number };

  reset() {
    this.initialized = false;
    this.seen.clear();
    this.legacy = undefined;
  }

  update({ beaconPickups, beaconPickup, beaconPickerId, round }: ArenaFrame): Pickup[] | undefined {
    const notify = this.initialized;
    this.initialized = true;
    if (beaconPickups) {
      this.legacy = undefined;
      let added: Pickup[] | undefined;
      for (const event of beaconPickups) {
        if (this.seen.has(event.id)) continue;
        this.seen.add(event.id);
        if (notify) (added ??= []).push(event);
      }
      while (this.seen.size > 64) {
        const oldest = this.seen.values().next().value;
        if (oldest !== undefined) this.seen.delete(oldest);
      }
      return added;
    }

    if (!beaconPickup) {
      this.legacy = undefined;
      return;
    }
    const previous = this.legacy;
    if (previous?.round === round && previous.benefit === beaconPickup && previous.pickerId === beaconPickerId) return;
    this.legacy = { round, benefit: beaconPickup, pickerId: beaconPickerId };
    if (notify) return [this.legacy];
  }
}
