import { createEffect } from "solid-js";

declare const el: HTMLDivElement | undefined;

createEffect(
  () => 1,
  () => el?.scrollIntoView({ block: "end" }),
);
