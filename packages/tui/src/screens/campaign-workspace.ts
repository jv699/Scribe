import {
  BoxRenderable,
  SelectRenderable,
  SelectRenderableEvents,
  TextRenderable,
  type CliRenderer,
  type KeyEvent,
  type Renderable,
  type SelectOption,
} from "@opentui/core";
import { makeSessionDialog } from "../components/session-dialog.ts";
import { makeQuitGuard } from "../components/confirm-dialog.ts";
import { enableSelectMouse, styleSelectFocus } from "../components/ui.ts";
import { errorMessage, truncate } from "@scribe/core/format.ts";
import { createSession, listSessions, type Session } from "@scribe/core/store/sessions.ts";
import { rereadCampaign, type Campaign } from "@scribe/core/store/campaigns.ts";
import type { ScribeFs } from "@scribe/core/platform/fs.ts";
import { theme } from "../theme.ts";
import type { ChatScreen } from "./chat.ts";
import type { SessionChats } from "./session-chats.ts";
import type { ChatState } from "@scribe/core/chat/controller.ts";
import {
  CAMPAIGN_GONE,
  makeCampaignSettingsPane,
  makeCharactersPane,
  makeStoryPane,
  type CampaignPane,
} from "./campaign-views.ts";
import type { Screen } from "./screen.ts";

const SIDEBAR_WIDTH = 32;
/** Row text width: the sidebar minus its padding, border, inset, and scroll indicator. */
const SESSION_ROW_WIDTH = SIDEBAR_WIDTH - 6;

export interface SessionChatHost {
  onBack: () => void;
  isInputActive: () => boolean;
  onInputFocus: () => void;
  onStateChange: (state: ChatState) => void;
}

export interface CampaignWorkspaceOptions {
  campaign: Campaign;
  /** The store the campaign lives in. */
  campaigns: ScribeFs;
  onBack: () => void;
  /** Keeps a session's chat that is still working when it is left, here or for the campaign list. */
  sessionChats: SessionChats;
  makeSessionChat: (session: Session, host: SessionChatHost) => Promise<ChatScreen>;
}

type Destination = "characters" | "story" | "settings";

function sessionOptions(sessions: readonly Session[], stateOf: (session: Session) => ChatState): SelectOption[] {
  return [
    ...sessions.map((session) => {
      const state = stateOf(session);
      const activity = state === "working" ? "… " : state === "awaiting-answer" ? "? " : "";
      // The status lives in the chat header, where there is room for it.
      return {
        name: truncate(`${activity}${String(session.number).padStart(3, "0")} ${session.title}`, SESSION_ROW_WIDTH),
        description: "",
      };
    }),
    { name: "+ New Session", description: "" },
  ];
}

/** The chat header for a session; it carries the status the sidebar has no room for. */
export function sessionChatTitle(session: Session): string {
  const title = `Session ${String(session.number).padStart(3, "0")} — ${session.title}`;
  return session.status === "planning" ? title : `${title} · ${session.status}`;
}

const destinationOptions: SelectOption[] = [
  { name: "Characters", description: "", value: "characters" satisfies Destination },
  { name: "Story So Far", description: "", value: "story" satisfies Destination },
  { name: "Settings", description: "", value: "settings" satisfies Destination },
];

export async function makeCampaignWorkspaceScreen(
  renderer: CliRenderer,
  options: CampaignWorkspaceOptions,
): Promise<Screen> {
  const { campaign } = options;
  let sessions = await listSessions(options.campaigns, campaign);
  let disposed = false;
  let modalOpen = false;
  let creating = false;
  let pane: "sidebar" | "chat" | "view" = sessions.length > 0 ? "chat" : "sidebar";
  let sidebarFocus: "sessions" | "destinations" = "sessions";
  let activation = 0;
  let chatGeneration = 0;
  let activeSessionNumber: number | null = null;
  let activeChatState: ChatState = "idle";
  let activeChat: ChatScreen | null = null;
  let activeHost: SessionChatHost | null = null;
  let activeView: CampaignPane | null = null;
  let activeDestination: Destination | null = null;
  /** What the right pane shows, set as soon as it is asked for (before it loads). */
  let openDestination: Destination | null = null;
  let auxiliaryChild: Renderable | null = null;

  /** The session's file: the campaigns folder can change in Settings while a chat works on. */
  const chatId = (session: Session): string => options.campaigns.describe(session.path);
  const chatState = (session: Session): ChatState =>
    session.number === activeSessionNumber ? activeChatState : options.sessionChats.leftState(chatId(session));

  const container = new BoxRenderable(renderer, {
    width: "100%",
    height: "100%",
    flexDirection: "row",
    backgroundColor: theme.background,
  });

  const sidebar = new BoxRenderable(renderer, {
    width: SIDEBAR_WIDTH,
    height: "100%",
    flexShrink: 0,
    flexDirection: "column",
    paddingTop: 1,
    paddingBottom: 1,
    paddingLeft: 1,
    paddingRight: 1,
    border: ["right"],
    borderColor: theme.surfaceActive,
    backgroundColor: theme.surface,
  });
  const campaignName = new TextRenderable(renderer, { content: campaign.name, fg: theme.accent });
  const campaignSystem = new TextRenderable(renderer, {
    content: campaign.system || "System not set",
    fg: theme.textMuted,
    marginBottom: 1,
  });
  sidebar.add(campaignName);
  sidebar.add(campaignSystem);
  sidebar.add(new TextRenderable(renderer, { content: "Sessions", fg: theme.textDim }));

  const status = new TextRenderable(renderer, { content: "", fg: theme.danger, height: 1 });
  sidebar.add(status);

  const sessionMenu = new SelectRenderable(renderer, {
    width: "100%",
    height: 1,
    flexGrow: 1,
    showDescription: false,
    showScrollIndicator: true,
    options: sessionOptions(sessions, chatState),
    selectedIndex: sessions.length > 0 ? sessions.length - 1 : 0,
    selectedBackgroundColor: theme.accent,
    selectedTextColor: theme.text,
  });
  enableSelectMouse(sessionMenu, () => !modalOpen && !creating);
  sidebar.add(sessionMenu);

  const destinationMenu = new SelectRenderable(renderer, {
    width: "100%",
    height: destinationOptions.length,
    flexShrink: 0,
    marginTop: 1,
    showDescription: false,
    options: destinationOptions,
    selectedBackgroundColor: theme.accent,
    selectedTextColor: theme.text,
  });
  enableSelectMouse(destinationMenu, () => !modalOpen && !creating);
  sidebar.add(destinationMenu);

  // Only the focused list wears the accent; an unfocused one points at what is open, if anything.
  const restyleSessionMenu = styleSelectFocus(sessionMenu, {
    keepWhenBlurred: () => activeSessionNumber !== null && openDestination === null,
    onBlur: () => {
      const index = sessions.findIndex((session) => session.number === activeSessionNumber);
      if (index >= 0) sessionMenu.setSelectedIndex(index);
    },
  });
  const restyleDestinationMenu = styleSelectFocus(destinationMenu, {
    keepWhenBlurred: () => openDestination !== null,
    onBlur: () => {
      const index = destinationOptions.findIndex((option) => option.value === openDestination);
      if (index >= 0) destinationMenu.setSelectedIndex(index);
    },
  });

  function setOpenDestination(destination: Destination | null): void {
    openDestination = destination;
    restyleSessionMenu();
    restyleDestinationMenu();
  }

  const rightPane = new BoxRenderable(renderer, {
    height: "100%",
    flexGrow: 1,
    flexDirection: "column",
    backgroundColor: theme.background,
  });
  rightPane.onMouseDown = () => {
    if (disposed || modalOpen) return;
    if (activeChat?.node.visible) pane = "chat";
  };

  container.add(sidebar);
  container.add(rightPane);

  function placeholder(message: string, tone: "normal" | "error" = "normal"): BoxRenderable {
    const box = new BoxRenderable(renderer, {
      width: "100%",
      height: "100%",
      justifyContent: "center",
      alignItems: "center",
    });
    box.add(new TextRenderable(renderer, {
      content: message,
      fg: tone === "error" ? theme.danger : theme.textMuted,
    }));
    return box;
  }

  function clearAuxiliary(): void {
    if (!auxiliaryChild) return;
    rightPane.remove(auxiliaryChild);
    auxiliaryChild.destroyRecursively();
    auxiliaryChild = null;
  }

  function showAuxiliary(child: Renderable): void {
    clearAuxiliary();
    auxiliaryChild = child;
    rightPane.add(child);
  }

  function disposeActiveView(): void {
    if (!activeView) return;
    const view = activeView;
    activeView = null;
    activeDestination = null;
    if (!disposed) setOpenDestination(null);
    view.dispose();
    if (auxiliaryChild === view.node) auxiliaryChild = null;
    rightPane.remove(view.node);
    view.node.destroyRecursively();
  }

  function disposeActiveChat(): void | Promise<void> {
    chatGeneration++;
    const host = activeHost;
    activeChat = null;
    activeHost = null;
    activeSessionNumber = null;
    activeChatState = "idle";
    const saved = host ? options.sessionChats.leave(host) : undefined;
    if (!disposed) refreshSessionOptions();
    return saved;
  }

  function focusSidebar(target: "sessions" | "destinations" = sidebarFocus): void {
    if (disposed) return;
    pane = "sidebar";
    sidebarFocus = target;
    (target === "sessions" ? sessionMenu : destinationMenu).focus();
  }

  function refreshSessionOptions(): void {
    const selected = sessionMenu.getSelectedIndex();
    sessionMenu.options = sessionOptions(sessions, chatState);
    sessionMenu.setSelectedIndex(Math.min(selected, sessions.length));
    // Which session is open may have changed under an unfocused list.
    restyleSessionMenu();
  }

  function focusCurrent(): void {
    if (disposed) return;
    if (pane === "chat" && activeChat) activeChat.focus?.();
    else if (pane === "view" && activeView) activeView.focus();
    else (sidebarFocus === "sessions" ? sessionMenu : destinationMenu).focus();
  }

  const interruptView = makeQuitGuard(renderer, {
    isDirty: () => activeView?.isDirty() ?? false,
    isBlocked: () => modalOpen || (activeView?.blocked ?? false),
    onOpen: () => {
      modalOpen = true;
    },
    onClose: () => {
      modalOpen = false;
      focusCurrent();
    },
  });

  function clearPendingChat(sessionNumber: number, generation: number): void {
    if (generation !== chatGeneration || activeSessionNumber !== sessionNumber) return;
    chatGeneration++;
    activeSessionNumber = null;
    activeChatState = "idle";
    if (!disposed) refreshSessionOptions();
  }

  function leaveActiveView(next: () => void): void {
    if (!activeView) {
      next();
      return;
    }
    activeView.requestLeave(() => {
      disposeActiveView();
      next();
    });
  }

  function showChat(): void {
    clearAuxiliary();
    if (!activeChat) return;
    activeChat.node.visible = true;
    pane = "chat";
    activeChat.focus?.();
  }

  async function activateSessionNow(session: Session): Promise<void> {
    if (disposed) return;
    const index = sessions.findIndex((candidate) => candidate.number === session.number);
    if (index >= 0) sessionMenu.setSelectedIndex(index);
    sidebarFocus = "sessions";
    setOpenDestination(null);

    if (activeChat && activeSessionNumber === session.number) {
      showChat();
      return;
    }

    const request = ++activation;
    disposeActiveChat();
    const chatRequest = chatGeneration;
    activeSessionNumber = session.number;
    activeChatState = "idle";
    refreshSessionOptions();
    clearAuxiliary();
    showAuxiliary(placeholder(`Opening session ${String(session.number).padStart(3, "0")}…`));

    const host: SessionChatHost = {
      onBack: () => focusSidebar("sessions"),
      isInputActive: () => !disposed && pane === "chat" && !modalOpen,
      onInputFocus: () => {
        if (!disposed && !modalOpen && activeChat?.node.visible) pane = "chat";
      },
      onStateChange: (state) => {
        if (
          disposed ||
          chatRequest !== chatGeneration ||
          activeSessionNumber !== session.number
        ) return;
        activeChatState = state;
        refreshSessionOptions();
      },
    };
    try {
      const chat = await options.sessionChats.open(chatId(session), host, (toHost) => options.makeSessionChat(session, toHost));
      if (disposed || request !== activation) {
        clearPendingChat(session.number, chatRequest);
        void options.sessionChats.leave(host);
        return;
      }
      activeChat = chat;
      activeHost = host;
      activeSessionNumber = session.number;
      rightPane.add(chat.node);
      // One left from behind a campaign view comes back hidden.
      showChat();
    } catch (error) {
      clearPendingChat(session.number, chatRequest);
      if (disposed || request !== activation) return;
      showAuxiliary(placeholder(
        `Failed to open session: ${errorMessage(error)}`,
        "error",
      ));
      focusSidebar("sessions");
    }
  }

  function activateSession(session: Session): void {
    leaveActiveView(() => void activateSessionNow(session));
  }

  async function showDestinationNow(destination: Destination): Promise<void> {
    if (disposed) return;
    const request = ++activation;
    disposeActiveView();
    setOpenDestination(destination);
    clearAuxiliary();
    if (activeChat) activeChat.node.visible = false;
    else disposeActiveChat();
    pane = "view";
    sidebarFocus = "destinations";
    showAuxiliary(placeholder(destination === "characters" ? "Opening characters…" : "Opening campaign…"));

    const paneOptions = {
      campaign,
      campaigns: options.campaigns,
      isActive: () => !disposed && pane === "view" && !modalOpen,
      isInteractive: () => !disposed && !modalOpen,
      onBack: () => focusSidebar("destinations"),
      onInputFocus: () => {
        if (!disposed && !modalOpen && activeView) pane = "view";
      },
      onCampaignChange: () => {
        campaignName.content = campaign.name;
        campaignSystem.content = campaign.system || "System not set";
      },
    };
    let view: CampaignPane;
    try {
      // The file may have changed since the campaign was opened: by hand, by the
      // agent, in another window. (Reading it also lets the clicked menu finish
      // handling focus before the newly mounted editor takes it.)
      if (!(await rereadCampaign(options.campaigns, campaign))) throw new Error(CAMPAIGN_GONE);
      if (disposed || request !== activation) return;
      paneOptions.onCampaignChange();
      view = await (destination === "characters"
        ? makeCharactersPane(renderer, paneOptions)
        : destination === "story"
          ? makeStoryPane(renderer, paneOptions)
          : makeCampaignSettingsPane(renderer, paneOptions));
    } catch (error) {
      if (disposed || request !== activation) return;
      showAuxiliary(placeholder(errorMessage(error), "error"));
      focusSidebar("destinations");
      return;
    }

    if (disposed || request !== activation) {
      view.dispose();
      view.node.destroyRecursively();
      return;
    }
    clearAuxiliary();
    activeView = view;
    activeDestination = destination;
    auxiliaryChild = view.node;
    rightPane.add(view.node);
    pane = "view";
    view.focus();
  }

  function showDestination(destination: Destination): void {
    if (activeView && activeDestination === destination && pane === "sidebar") {
      pane = "view";
      activeView.focus();
      return;
    }
    leaveActiveView(() => void showDestinationNow(destination));
  }

  function updateSessions(next: Session[], selected?: Session): void {
    sessions = next;
    refreshSessionOptions();
    const selectedIndex = selected
      ? sessions.findIndex((session) => session.number === selected.number)
      : Math.max(0, sessions.length - 1);
    sessionMenu.setSelectedIndex(selectedIndex >= 0 ? selectedIndex : sessions.length);
  }

  async function openCreated(session: Session): Promise<void> {
    creating = true;
    try {
      const next = await listSessions(options.campaigns, campaign);
      if (disposed) return;
      updateSessions(next, session);
      status.content = "";
    } catch (error) {
      if (disposed) return;
      status.content = `Failed to list sessions: ${errorMessage(error)}`;
      focusSidebar("sessions");
      return;
    } finally {
      creating = false;
    }
    await activateSessionNow(session);
  }

  let sessionDialog: ReturnType<typeof makeSessionDialog>;
  function openSessionDialog(): void {
    modalOpen = true;
    sessionDialog.open(campaign.nextSession);
  }

  sessionDialog = makeSessionDialog(renderer, {
    onSubmit: async (sessionTitle) => {
      const session = await createSession(options.campaigns, campaign, sessionTitle);
      // Created: from here on a failure is the sidebar's to say, not the form's.
      modalOpen = false;
      if (!disposed) void openCreated(session);
    },
    onCancel: () => {
      modalOpen = false;
      focusSidebar("sessions");
    },
  });
  renderer.root.add(sessionDialog.layer);

  sessionMenu.on(SelectRenderableEvents.ITEM_SELECTED, (index: number) => {
    if (modalOpen || creating) return;
    const session = sessions[index];
    if (session) activateSession(session);
    else if (index === sessions.length) leaveActiveView(openSessionDialog);
  });

  destinationMenu.on(SelectRenderableEvents.ITEM_SELECTED, (index: number) => {
    if (modalOpen || creating) return;
    const destination = destinationOptions[index]?.value as Destination | undefined;
    if (destination) showDestination(destination);
  });

  const onScreenKeypress = (key: KeyEvent): void => {
    if (modalOpen || pane !== "sidebar") return;
    if (key.name === "escape") {
      key.preventDefault();
      leaveActiveView(options.onBack);
      return;
    }
    if (key.name === "tab") {
      key.preventDefault();
      sidebarFocus = renderer.currentFocusedRenderable === sessionMenu ? "destinations" : "sessions";
      (sidebarFocus === "sessions" ? sessionMenu : destinationMenu).focus();
      return;
    }
    if (
      (key.name === "down" || key.name === "j") &&
      renderer.currentFocusedRenderable === sessionMenu &&
      sessionMenu.getSelectedIndex() === sessions.length
    ) {
      key.preventDefault();
      sidebarFocus = "destinations";
      destinationMenu.setSelectedIndex(0);
      destinationMenu.focus();
      return;
    }
    if (
      (key.name === "up" || key.name === "k") &&
      renderer.currentFocusedRenderable === destinationMenu &&
      destinationMenu.getSelectedIndex() === 0
    ) {
      key.preventDefault();
      sidebarFocus = "sessions";
      sessionMenu.setSelectedIndex(sessions.length);
      sessionMenu.focus();
    }
  };
  renderer.keyInput.on("keypress", onScreenKeypress);
  // A chat left working says when it is done, or has a question.
  const unsubscribe = options.sessionChats.subscribe(() => {
    if (!disposed) refreshSessionOptions();
  });

  if (sessions.length > 0) await activateSessionNow(sessions[sessions.length - 1]!);
  else showAuxiliary(placeholder("No sessions yet — create one from the sidebar."));

  return {
    node: container,
    focus: focusCurrent,
    handleInterrupt: (quit) => {
      // Unsaved campaign edits are asked about even while the sidebar has focus.
      if (activeView && interruptView(quit) === "handled") return "handled";
      return pane === "chat" && activeChat ? (activeChat.handleInterrupt?.(quit) ?? "quit") : "quit";
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      activation++;
      renderer.keyInput.off("keypress", onScreenKeypress);
      unsubscribe();
      sessionDialog.close();
      renderer.root.remove(sessionDialog.layer);
      sessionDialog.layer.destroyRecursively();
      disposeActiveView();
      const saved = disposeActiveChat();
      clearAuxiliary();
      return saved;
    },
  };
}
