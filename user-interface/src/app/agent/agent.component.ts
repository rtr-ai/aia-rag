import {
  afterEveryRender,
  Component,
  HostListener,
  Inject,
  LOCALE_ID,
  NgZone,
} from "@angular/core";
import { NgClass } from "@angular/common";
import { FormsModule } from "@angular/forms";
import { fetchEventSource } from "@microsoft/fetch-event-source";
import { environment } from "../../environments/environment";
import {
  AgentEvent,
  EnergyData,
  Entry,
  Limits,
  LlmMessage,
  NestedLlmCall,
  ToolSpec,
} from "./agent-models";

class ResumeExpiredError extends Error {}

@Component({
  selector: "app-agent",
  imports: [NgClass, FormsModule],
  templateUrl: "./agent.component.html",
  styleUrl: "./agent.component.scss",
})
export class AgentComponent {
  readonly exampleQuestion =
    $localize`:@@agentExampleQuestion:Gilt das Verbot der Emotionserkennung am Arbeitsplatz (Art. 5 AI Act) heute schon?`;
  userPrompt = "";
  submittedPrompt = "";
  maxLength = 500;
  answerText = "";

  running = false;
  done = false;
  backendAvailable = true;
  errorMessage = "";
  maxTurnsReached = false;
  entries: Entry[] = [];
  tools: ToolSpec[] = [];
  toolDisplayNames: Record<string, string> = {};
  limits: Limits | null = null;
  totalEnergy: EnergyData | null = null;
  totalDuration: number | null = null;
  queuePosition: number | null = null;

  private nextId = 0;
  private following = false;
  private lastScrollY = 0;
  private touchY = 0;
  private readonly followMargin = 200;
  private readonly followTolerance = 40;
  private callOffsets: Record<string, number> = {};
  private readonly errorGeneric = $localize`:@@agentErrorGeneric:Bei der Bearbeitung Ihrer Anfrage ist ein Fehler aufgetreten.`;
  private readonly errorRecoverable = $localize`:@@agentErrorRecoverable:Das Sprachmodell ist derzeit ausgelastet. Bitte versuchen Sie es später erneut.`;
  private readonly errorResumeExpired = $localize`:@@agentErrorResumeExpired:Die Rückfrage ist abgelaufen oder wurde bereits beantwortet. Bitte stellen Sie Ihre Frage erneut.`;

  constructor(
    private zone: NgZone,
    @Inject(LOCALE_ID) public locale: string
  ) {
    afterEveryRender(() => this.followEnd());
  }

  @HostListener("window:wheel", ["$event"])
  onWheel(ev: WheelEvent) {
    if (ev.deltaY < 0) this.following = false;
  }

  @HostListener("window:keydown", ["$event"])
  onKeydown(ev: KeyboardEvent) {
    if ((ev.target as HTMLElement | null)?.closest?.("input, textarea")) return;
    if (
      ["ArrowUp", "PageUp", "Home"].includes(ev.key) ||
      (ev.key === " " && ev.shiftKey)
    ) {
      this.following = false;
    }
  }

  @HostListener("window:touchstart", ["$event"])
  onTouchStart(ev: TouchEvent) {
    this.touchY = ev.touches[0]?.clientY ?? 0;
  }

  @HostListener("window:touchmove", ["$event"])
  onTouchMove(ev: TouchEvent) {
    const y = ev.touches[0]?.clientY ?? 0;
    if (y > this.touchY) this.following = false;
    this.touchY = y;
  }

  // Clicking the page scrollbar or inside the transcript (expanding a step,
  // selecting text) means the user wants to look at something else.
  @HostListener("window:pointerdown", ["$event"])
  onPointerDown(ev: PointerEvent) {
    const onScrollbar = ev.clientX >= document.documentElement.clientWidth;
    if (onScrollbar || (ev.target as HTMLElement | null)?.closest?.("#agentTranscript")) {
      this.following = false;
    }
  }

  // Only downward scrolls re-enable following: upward scrollY changes also
  // come from scroll anchoring when earlier steps collapse.
  @HostListener("window:scroll")
  onScroll() {
    const y = window.scrollY;
    if (this.running && y > this.lastScrollY && this.distanceToEnd() <= this.followTolerance) {
      this.following = true;
    }
    this.lastScrollY = y;
  }

  toolCallCount(tool: string): number {
    const count = this.entries.filter(
      (e) => e.kind === "tool" && e.toolName === tool
    ).length;
    return Math.max(0, count - (this.callOffsets[tool] ?? 0));
  }
  formatTokens(n: number | undefined): string {
    return n === undefined ? "" : new Intl.NumberFormat("de-DE").format(n);
  }
  formatKWh(value: number): string {
    return value.toFixed(6).replace(".", ",");
  }
  formatSeconds(s: number): string {
    return s.toFixed(1).replace(".", ",");
  }
  formatScore(score: number): string {
    return score.toFixed(3).replace(".", ",");
  }
  skipReasonLabel(reason: string): string {
    switch (reason) {
      case "duplicate":
        return $localize`:@@agentSourcesSkipDuplicate:Dublette`;
      case "context_window":
        return $localize`:@@agentSourcesSkipContextWindow:Kontextfenster voll`;
      default:
        return $localize`:@@agentSourcesSkipGeneric:übersprungen`;
    }
  }
  ragNestedCall(e: Entry): NestedLlmCall | undefined {
    if (e.toolName !== "search_ai_act") return undefined;
    return e.nestedCalls?.[e.nestedCalls.length - 1];
  }
  ragResultText(e: Entry): string {
    if (e.resultText !== undefined) return e.resultText;
    return this.ragNestedCall(e)?.content ?? "";
  }
  toggle(id: string) {
    const el = document.getElementById(id);
    if (el) el.classList.toggle("uk-hidden");
  }

  isFinal(e: Entry): boolean {
    return e.kind === "llm" && !e.toolCalls?.length;
  }
  toggleCollapse(e: Entry) {
    if (!this.isFinal(e)) e.collapsed = !e.collapsed;
  }
  loadExample() {
    this.userPrompt = this.exampleQuestion;
  }
  get queueMessage(): string {
    return $localize`:@@agentQueued:Der Agent bearbeitet gerade andere Anfragen. Ihre Anfrage ist an Position ${this.queuePosition}:position: der Warteschlange und startet automatisch.`;
  }

  toolIcon(name?: string): string {
    switch (name) {
      case "current_date":
        return "bi-calendar3";
      case "search_ai_act":
        return "bi-search";
      case "check_applicability":
        return "bi-calendar-check";
      case "ask_user":
        return "bi-chat-dots";
      default:
        return "bi-gear";
    }
  }
  toolDisplayName(name?: string): string {
    return name ? this.toolDisplayNames[name] ?? name : "";
  }
  toolArgLabel(name?: string): string {
    switch (name) {
      case "current_date":
        return $localize`:@@agentToolArgTimezone:Zeitzone`;
      case "search_ai_act":
        return $localize`:@@agentToolArgQuery:Suchbegriff`;
      case "check_applicability":
        return $localize`:@@agentToolArgApplicability:Bestimmung · Stichtag`;
      case "ask_user":
        return $localize`:@@agentToolArgQuestion:Rückfrage`;
      case "read_source":
        return $localize`:@@agentToolArgReferences:Fundstellen`;
      default:
        return $localize`:@@agentToolArgDefault:Argument`;
    }
  }
  toolArg(e: Entry): string {
    if (e.toolName === "ask_user" && e.args) {
      return String(e.args["question"] ?? "");
    }
    if (e.toolName === "read_source" && e.args) {
      const refs = Array.isArray(e.args["references"])
        ? (e.args["references"] as Array<Record<string, unknown>>)
        : [];
      return refs
        .map((r) => {
          const unit =
            r["unit"] === "recital" ? "ErwG" : r["unit"] === "annex" ? "Anhang" : "Art";
          const sub = r["sub"] ? `(${r["sub"]})` : "";
          return `${unit} ${r["number"]}${sub}`;
        })
        .join(" · ");
    }
    if (e.toolName === "check_applicability" && e.args) {
      const part = (key: string, prefix: RegExp) =>
        String(e.args?.[key] ?? "").trim().replace(prefix, "").trim();
      const article = part("article", /^(?:artikel|article|art\.?)\s*/i);
      const paragraph = part("paragraph", /^(?:absatz|abs\.?|para\.?)\s*/i);
      const letter = part("letter", /^(?:buchstabe|letter|lit\.?)\s*/i);
      const date = String(e.args["date"] ?? "").trim();
      let reference = $localize`:@@agentToolArgArticle:Art ${article}:article:`;
      if (paragraph && letter) {
        reference = $localize`:@@agentToolArgArticleParagraphLetter:Art ${article}:article: Abs ${paragraph}:paragraph: lit ${letter}:letter:`;
      } else if (paragraph) {
        reference = $localize`:@@agentToolArgArticleParagraph:Art ${article}:article: Abs ${paragraph}:paragraph:`;
      }
      return date ? `${reference} · ${date}` : reference;
    }
    if (e.args) {
      return Object.values(e.args)
        .filter((v) => v !== null && v !== undefined && v !== "")
        .map((v) => String(v))
        .join(" · ");
    }
    return e.argsJson ?? "";
  }
  toolSignature(tool: ToolSpec): string {
    const props = tool.parameters.properties ?? {};
    const required = tool.parameters.required ?? [];
    const params = Object.entries(props).map(([name, prop]) =>
      required.includes(name)
        ? `${name}: ${prop.type ?? "any"}`
        : `${name}?: ${prop.type ?? "any"}`
    );
    return `${tool.name}(${params.join(", ")})`;
  }

  private truncate(s: string, n = 90): string {
    const t = s.replace(/\s+/g, " ").trim();
    return t.length > n ? t.slice(0, n) + " …" : t;
  }
  messageSummary(m: LlmMessage): string {
    switch (m.role) {
      case "system":
        return $localize`:@@agentCtxSummarySystem:System-Prompt (+ Tool-Definitionen)`;
      case "user":
        return this.truncate(m.content);
      case "tool":
        return `${m.tool_name}() → ${this.truncate(m.content, 80)}`;
      default: {
        if (!m.tool_calls.length) {
          return this.truncate(m.content);
        }
        const names = m.tool_calls.map((tc) => tc.name).join(", ");
        return `${this.truncate(m.reasoning || m.content, 64)} → ${names}(…)`;
      }
    }
  }
  messageFullText(m: LlmMessage): string {
    if (m.role === "assistant") {
      let text = m.reasoning ? m.reasoning + "\n\n" : "";
      text += m.content;
      for (const tc of m.tool_calls) {
        text += `\n\n→ tool_call: ${tc.name}(${tc.raw_arguments})`;
      }
      return text.trim();
    }
    return m.content;
  }

  get roundCount(): number {
    return this.entries.filter((e) => e.kind === "llm").length;
  }
  get waiting(): boolean {
    return this.entries.some((e) => e.status === "waiting");
  }
  get chips(): Entry[] {
    return this.entries.filter((e) => e.kind === "llm" || e.kind === "tool");
  }
  get loopActive(): { node: string; edge: string } {
    if (this.done) return { node: "antwort", edge: "nein" };
    const e = this.entries[this.entries.length - 1];
    if (!e || !this.running || e.status !== "running") return { node: "", edge: "" };
    if (e.kind === "tool") return { node: "tool", edge: "zurueck" };
    if (e.kind !== "llm") return { node: "llm", edge: "" };
    if (e.toolCalls?.length) return { node: "llm", edge: "ja" };
    if (e.content) return { node: "antwort", edge: "nein" };
    return { node: "llm", edge: "" };
  }
  chipLabel(e: Entry): string {
    if (e.kind === "llm") {
      return e.toolCalls?.length ? "LLM" : $localize`:@@agentChipFinalAnswer:✓ Antwort`;
    }
    return this.toolDisplayName(e.toolName) + (e.isError ? " ✗" : "");
  }
  chipClass(e: Entry): string {
    const cls: string[] = [];
    if (e.kind === "llm") cls.push(e.toolCalls?.length ? "chip-llm" : "chip-final");
    else cls.push("chip-tool");
    if (e.isError) cls.push("chip-error");
    if (e.status === "running") cls.push("chip-running");
    return cls.join(" ");
  }
  jumpTo(id: number) {
    this.following = false;
    const entry = this.entries.find((e) => e.id === id);
    if (entry) entry.collapsed = false;
    document
      .getElementById("entry-" + id)
      ?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  private distanceToEnd(): number {
    const el = document.getElementById("agentTranscript");
    if (!el) return 0;
    return el.getBoundingClientRect().bottom - (window.innerHeight - this.followMargin);
  }

  // Runs after every render; the render after the run stops (answer finished
  // or ask_user question shown) still scrolls once, then following ends.
  private followEnd() {
    if (!this.following) return;
    const distance = this.distanceToEnd();
    if (distance > 0) window.scrollBy({ top: distance, behavior: "instant" });
    if (!this.running) this.following = false;
  }

  async run() {
    if (this.running) return;
    this.entries = [];
    this.nextId = 0;
    this.done = false;
    this.running = true;
    this.following = true;
    this.errorMessage = "";
    this.maxTurnsReached = false;
    this.answerText = "";
    this.callOffsets = {};
    this.tools = [];
    this.toolDisplayNames = {};
    this.limits = null;
    this.totalEnergy = null;
    this.totalDuration = null;
    this.submittedPrompt = this.userPrompt;

    setTimeout(
      () =>
        document
          .getElementById("agentRun")
          ?.scrollIntoView({ behavior: "smooth" }),
      150
    );

    await this.streamEvents("agent", {
      prompt: this.userPrompt,
      language: this.locale === "en" ? "en" : "de",
    });
  }

  async resume(entry: Entry, answer: string) {
    const text = answer.trim();
    if (this.running || !text || !entry.resumeToken) return;
    const token = entry.resumeToken;
    entry.resumeToken = undefined;
    entry.status = "running";
    this.answerText = "";
    this.errorMessage = "";
    this.running = true;
    this.following = true;
    this.callOffsets = {};
    for (const e of this.entries) {
      if (e.toolName && e.toolName !== "ask_user") {
        this.callOffsets[e.toolName] = Math.max(
          this.callOffsets[e.toolName] ?? 0,
          e.callIndex ?? 0
        );
      }
    }
    await this.streamEvents("agent/resume", {
      resume_token: token,
      answer: text,
    });
  }

  private async streamEvents(path: string, body: object): Promise<void> {
    this.queuePosition = null;
    try {
      await fetchEventSource(`${environment.LLM_ENDPOINT}/${path}`, {
        method: "POST",
        openWhenHidden: true,
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        body: JSON.stringify(body),
        onopen: (response: Response): Promise<void> => {
          if (response.ok && response.status === 200) {
            return Promise.resolve();
          } else if (response.status === 404 && path === "agent/resume") {
            throw new ResumeExpiredError();
          } else if (
            response.status >= 400 &&
            response.status < 500 &&
            response.status !== 429
          ) {
            console.error("Client-Side Error opening LLM Stream", response);
          }
          throw new Error("Error opening LLM Stream");
        },
        onerror: (err) => {
          if (err instanceof ResumeExpiredError) throw err;
          this.onErrorHappened();
          throw new Error();
        },
        onmessage: (event: { data: string }) => {
          if (!event.data || event.data.length === 0) {
            return;
          }
          try {
            const ev = JSON.parse(event.data) as AgentEvent;
            this.zone.run(() => this.handleEvent(ev));
          } catch (e: any) {
            console.error("Unable to parse JSON", e);
            console.log("Received data", event.data);
            this.onErrorHappened();
          }
        },
        onclose: () => {
          this.zone.run(() => {
            this.queuePosition = null;
            if (this.running) {
              this.running = false;
              this.errorMessage = this.errorGeneric;
            }
          });
        },
      });
    } catch (e) {
      if (e instanceof ResumeExpiredError) {
        this.zone.run(() => this.onResumeExpired());
      } else {
        this.onErrorHappened();
      }
    }
  }

  private onResumeExpired() {
    this.running = false;
    for (const e of this.entries) {
      if (e.status === "running") {
        e.status = "done";
      }
    }
    this.errorMessage = this.errorResumeExpired;
    this.userPrompt = this.submittedPrompt;
  }

  private onErrorHappened() {
    this.running = false;
    this.queuePosition = null;
    this.backendAvailable = false;
    setTimeout(() => (this.backendAvailable = true), 12000);
  }

  private handleEvent(ev: AgentEvent) {
    if (ev.type === "run_queued") {
      this.queuePosition = ev.payload.position;
      return;
    }
    this.queuePosition = null;
    if (ev.parent_step_id !== null) {
      this.handleNestedEvent(ev);
      return;
    }
    switch (ev.type) {
      case "run_started":
        this.tools = ev.payload.tools;
        this.toolDisplayNames = ev.payload.tool_display_names;
        this.limits = ev.payload.limits;
        break;
      case "system_prompt":
        this.addEntry({ kind: "system", status: "done", systemText: ev.payload.text });
        break;
      case "user_message":
        this.addEntry({ kind: "user", status: "done", userText: ev.payload.text });
        break;
      case "turn_started":
        this.addEntry({
          kind: "llm",
          status: "running",
          stepId: ev.step_id,
          contextMessages: ev.payload.message_count,
          contextTokens: ev.payload.context_tokens,
          reasoning: "",
          content: "",
          toolCalls: [],
        });
        break;
      case "llm_request": {
        const entry = this.entryFor(ev.step_id);
        if (entry) entry.messages = ev.payload.messages;
        break;
      }
      case "reasoning_delta":
      case "content_delta": {
        const entry = this.entryFor(ev.step_id);
        if (!entry) break;
        if (ev.type === "reasoning_delta") {
          entry.reasoning += ev.payload.text;
        } else {
          entry.content += ev.payload.text;
        }
        break;
      }
      case "tool_call": {
        const entry = this.entryFor(ev.step_id);
        if (!entry) break;
        entry.toolCalls!.push(ev.payload);
        break;
      }
      case "llm_finished": {
        const entry = this.entryFor(ev.step_id);
        if (!entry) break;
        entry.status = "done";
        entry.energy = ev.payload.energy;
        entry.duration = ev.payload.duration;
        entry.ttft = ev.payload.time_to_first_token;
        entry.generationDuration = ev.payload.generation_duration;
        for (const p of this.entries) {
          if (p.id < entry.id && p.kind !== "system") {
            p.collapsed = true;
          }
        }
        break;
      }
      case "tool_started": {
        const tc = this.entries
          .flatMap((e) => (e.kind === "llm" ? e.toolCalls ?? [] : []))
          .find((t) => t.tool_call_id === ev.payload.tool_call_id);
        this.addEntry({
          kind: "tool",
          status: "running",
          stepId: ev.step_id,
          toolName: ev.payload.name,
          args: ev.payload.arguments,
          callIndex: ev.payload.call_index,
          budgetIndex:
            ev.payload.call_index - (this.callOffsets[ev.payload.name] ?? 0),
          argsJson: tc?.arguments,
        });
        break;
      }
      case "tool_substep": {
        const entry = this.entryFor(ev.step_id);
        if (!entry) break;
        if (!entry.subSteps) entry.subSteps = [];
        entry.subSteps.push(ev.payload);
        break;
      }
      case "rag_sources": {
        const entry = this.entryFor(ev.step_id);
        if (entry) {
          entry.sources = ev.payload.sources;
          entry.sourcesDuration = ev.payload.duration;
        }
        break;
      }
      case "tool_result": {
        const entry = this.entryFor(ev.step_id);
        if (!entry) break;
        entry.resultText = ev.payload.text;
        entry.isError = ev.payload.is_error;
        break;
      }
      case "tool_finished": {
        const entry = this.entryFor(ev.step_id);
        if (!entry) break;
        entry.status = "done";
        entry.duration = ev.payload.duration;
        entry.energy = ev.payload.energy;
        break;
      }
      case "awaiting_user": {
        const entry = this.entryFor(ev.step_id);
        if (entry) {
          entry.status = "waiting";
          entry.question = ev.payload.question;
          entry.options = ev.payload.options ?? [];
          entry.resumeToken = ev.payload.resume_token;
          entry.collapsed = false;
        }
        this.running = false;
        break;
      }
      case "limit_reached":
        if (ev.payload.limit === "max_turns") {
          this.maxTurnsReached = true;
        }
        break;
      case "error":
        this.errorMessage = ev.payload.recoverable
          ? this.errorRecoverable
          : this.errorGeneric;
        break;
      case "run_finished":
        for (const e of this.entries) {
          if (e.status === "running") {
            e.status = "done";
          }
        }
        this.totalEnergy = ev.payload.energy;
        this.totalDuration = ev.payload.duration;
        this.running = false;
        this.done = true;
        break;
    }
  }

  private handleNestedEvent(ev: AgentEvent) {
    const parent = this.entryFor(ev.parent_step_id);
    if (!parent) return;
    switch (ev.type) {
      case "system_prompt": {
        const call = this.nestedCallFor(parent, ev.step_id!);
        call.systemText = ev.payload.text;
        break;
      }
      case "llm_request": {
        const call = this.nestedCallFor(parent, ev.step_id!);
        call.messages = ev.payload.messages;
        break;
      }
      case "reasoning_delta":
      case "content_delta": {
        const call = this.nestedCallFor(parent, ev.step_id!);
        if (ev.type === "reasoning_delta") {
          call.reasoning += ev.payload.text;
        } else {
          call.content += ev.payload.text;
        }
        break;
      }
      case "llm_finished": {
        const call = this.nestedCallFor(parent, ev.step_id!);
        call.status = "done";
        call.duration = ev.payload.duration;
        call.ttft = ev.payload.time_to_first_token;
        call.generationDuration = ev.payload.generation_duration;
        call.energy = ev.payload.energy;
        break;
      }
    }
  }

  private nestedCallFor(entry: Entry, stepId: string): NestedLlmCall {
    if (!entry.nestedCalls) entry.nestedCalls = [];
    let call = entry.nestedCalls.find((c) => c.stepId === stepId);
    if (!call) {
      call = { stepId, reasoning: "", content: "", status: "running" };
      entry.nestedCalls.push(call);
    }
    return call;
  }

  private entryFor(stepId: string | null): Entry | undefined {
    return this.entries.find((e) => e.stepId === stepId);
  }

  private addEntry(partial: Partial<Entry> & Pick<Entry, "kind" | "status">) {
    const entry: Entry = { id: this.nextId++, stepId: null, ...partial };
    this.entries.push(entry);
  }
}
