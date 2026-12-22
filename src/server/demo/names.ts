/** Made-up business names for demos: "Copper Heron Studio". */
const FIRST = [
  "Amber",
  "Birch",
  "Cobalt",
  "Copper",
  "Coral",
  "Hazel",
  "Indigo",
  "Juniper",
  "Lunar",
  "Maple",
  "Quiet",
  "Saffron",
  "Silver",
  "Velvet",
  "Willow",
];
const SECOND = [
  "Badger",
  "Comet",
  "Falcon",
  "Fern",
  "Harbour",
  "Heron",
  "Lantern",
  "Meadow",
  "Otter",
  "Pebble",
  "Pine",
  "Sparrow",
  "Thistle",
];
const THIRD = ["Collective", "Creative", "Design Co.", "Studio", "Workshop"];

function pick(list: readonly string[]): string {
  return list[crypto.getRandomValues(new Uint32Array(1))[0]! % list.length]!;
}

export function demoBusinessName(): string {
  return `${pick(FIRST)} ${pick(SECOND)} ${pick(THIRD)}`;
}
