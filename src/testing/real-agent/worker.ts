import { runBundle } from "../../bundle-program.ts";
import { RepairScript } from "./workflow.ts";

runBundle(RepairScript, { repository: "tests" });
