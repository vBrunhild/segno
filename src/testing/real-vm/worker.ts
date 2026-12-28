import { runBundle } from "../../bundle-program.ts";
import { SurviveStops } from "./workflow.ts";

runBundle(SurviveStops, { repository: "tests" });
