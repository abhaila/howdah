import { button } from "@ui/button";
import { badge } from "@multi/badge";
import { fmt } from "@ws/shared";
import { deep } from "@ws/shared/deep";
import { title } from "./title";
import { lonely } from "@ws/lonely";
import { useState } from "react";
import { ghost } from "@ui/nothing-here";

export function render(): string {
  useState();
  lonely();
  ghost();
  return button(fmt(1)) + badge(deep()) + title();
}
