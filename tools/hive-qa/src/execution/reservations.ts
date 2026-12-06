import fs from "node:fs";
import { join } from "node:path";
import {
  acquireLock,
  encode,
  equal,
  hash,
  type Identity,
  info,
  readJson,
} from "../platform/files.ts";
import { errorCode, ownerIdentity, QAError } from "../platform/linux.ts";
import type { Slots } from "../results/read-run.ts";
import { RESERVATION_PUBLICATION, type Store } from "../results/store.ts";

function slotKey(base: string, slot: string): string {
  return hash(
    `${fs.readFileSync("/etc/machine-id", "utf8").trim()}\0${base}\0${slot}`,
  );
}

interface Scope {
  workspace_id: string | null;
  workspace_root: string;
  records: Record<string, string>;
}
export interface Reservation {
  run: string;
  slug: string;
  phase: "reserved" | "bound";
  owner?: ReturnType<typeof ownerIdentity>;
  scope?: Scope;
  generation?: string;
  directory_identity?: Identity;
}

interface Publication {
  schema: 1;
  base: string;
  run: string;
  slots: Slots;
  owner: ReturnType<typeof ownerIdentity>;
  phase: "prepared" | "publishing" | "execution";
}

export class Reservations {
  readonly store: Store;
  readonly base: string;
  readonly slots: Slots;
  readonly run: string;
  readonly paths: Record<string, string>;
  readonly publication: string;

  constructor(store: Store, base: string, slots: Slots, run: string) {
    this.store = store;
    this.base = base;
    this.slots = slots;
    this.run = run;
    this.publication = join(store.runs, run, RESERVATION_PUBLICATION);
    this.paths = Object.fromEntries(
      Object.values(slots).map((slot) => [
        slot,
        join(store.reservations, `${slotKey(base, slot)}.json`),
      ]),
    );
  }

  acquire(): () => void {
    const locks: (() => void)[] = [];
    const close = () => {
      for (const unlock of locks.reverse()) unlock();
    };
    try {
      for (const [slot, path] of Object.entries(this.paths).sort(
        ([, a], [, b]) => a.localeCompare(b),
      )) {
        try {
          locks.push(
            acquireLock(path.replace(/\.json$/, ".lock"), true, false),
          );
        } catch (error) {
          if (errorCode(error) !== "EAGAIN") throw error;
          const record = info(path) ? readJson<Reservation>(path) : undefined;
          throw new QAError(
            `Slot ${slot} is locked by ${record?.run ?? "an owner publishing its reservation"}.`,
          );
        }
      }
      return close;
    } catch (error) {
      close();
      throw error;
    }
  }

  private record(slug: string, owner: Publication["owner"]): Reservation {
    return { slug, run: this.run, phase: "reserved", owner };
  }

  private publicationRecord(
    { boot, pid, ticks }: Publication["owner"],
    phase: Publication["phase"],
  ): Publication {
    return {
      schema: 1,
      base: this.base,
      run: this.run,
      slots: this.slots,
      owner: { boot, pid, ticks },
      phase,
    };
  }

  initialPublication(owner: Publication["owner"]): Publication {
    return this.publicationRecord(owner, "prepared");
  }

  claim(): void {
    this.store.publishBatch(() => {
      const intent = this.publicationRecord(ownerIdentity(), "publishing");
      if (
        !equal(
          readJson(this.publication),
          this.initialPublication(intent.owner),
        )
      )
        throw new QAError("The initial reservation publication has changed.");
      const records = Object.entries(this.paths).map(([slug, path]) => {
        const current = info(path) ? readJson<Reservation>(path) : undefined;
        if (
          current &&
          !info(join(this.store.runs, current.run, "released.json"))
        )
          throw new QAError(
            `Slot ${slug} has an unresolved reservation for ${current.run}.`,
          );
        return {
          path,
          replace: !!current,
          bytes: encode(this.record(slug, intent.owner)),
        };
      });
      return {
        value: undefined,
        run: this.run,
        writes: [
          { path: this.publication, bytes: encode(intent), replace: true },
          ...records,
          // Fixture operations begin only after the last transition is durable.
          {
            path: this.publication,
            bytes: encode({ ...intent, phase: "execution" }),
            replace: true,
          },
        ],
      };
    });
  }

  requireClaims(): void {
    for (const [slug, path] of Object.entries(this.paths)) {
      const current = info(path) ? readJson<Reservation>(path) : undefined;
      if (current?.run !== this.run || current.slug !== slug)
        throw new QAError(
          `Slot ${slug} has no matching unresolved reservation.`,
        );
    }
  }

  verifyUnstarted(
    owner: Publication["owner"],
  ): "prepared" | "publishing" | false {
    if (!info(this.publication)) return false;
    const publication = readJson<Publication>(this.publication);
    if (!equal(publication, this.publicationRecord(owner, publication.phase)))
      throw new QAError(
        "Reservation publication does not match its original run and owner.",
      );
    if (publication.phase === "execution") return false;
    if (publication.phase !== "prepared" && publication.phase !== "publishing")
      throw new QAError("Reservation publication has an unknown phase.");
    for (const [slug, path] of Object.entries(this.paths)) {
      const current = info(path) ? readJson<Reservation>(path) : undefined;
      if (
        current &&
        (typeof current.run !== "string" ||
          current.slug !== slug ||
          (current.run === this.run &&
            (publication.phase === "prepared" ||
              !equal(current, this.record(slug, publication.owner)))))
      )
        throw new QAError(
          `Slot ${slug} no longer matches its unstarted reservation.`,
        );
    }
    return publication.phase;
  }

  bind(
    slug: string,
    scope: Scope,
    generation: string,
    directoryIdentity: Identity,
  ): void {
    const path = this.paths[slug];
    this.store.put(
      path,
      {
        ...readJson<Reservation>(path),
        phase: "bound",
        scope,
        generation,
        directory_identity: directoryIdentity,
      },
      this.run,
      true,
      true,
    );
  }
}
