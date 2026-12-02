import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { KanbanCardActions } from "@/components/kanban/KanbanCardActions";
import type { Stage } from "@/lib/kanban/types";
import type { Lead } from "@/lib/types/leads";

/**
 * 9263 — no funil Pedidos todo pedido já foi ganho na cotação: o funil não tem
 * etapa de ganho nem de perda, e o card não oferece ganhar, ganho parcial nem
 * perder. A régua é das ETAPAS — a mesma com que o servidor recusaria —, não o
 * nome do funil.
 */

const get = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/client", () => ({ apiClient: { post: vi.fn(), get, patch: vi.fn() } }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } }));
vi.mock("@/hooks/auth/AuthProvider", () => ({ usePermission: () => true }));
vi.mock("@/hooks/kanban/useUpdateLead", () => ({
  useWinLead: () => ({ mutate: vi.fn(), isPending: false }),
  useEditLead: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("@/hooks/inbox/useAssignableMembers", () => ({
  useAssignableMembers: () => ({ data: [] }),
}));
vi.mock("@/hooks/kanban/useAssignableAgents", () => ({
  useAssignableAgents: () => ({ data: [] }),
}));
vi.mock("@/components/kanban/LoseLeadDialog", () => ({ LoseLeadDialog: () => null }));
vi.mock("@/components/kanban/MoveToOtherPipelineDialog", () => ({
  MoveToOtherPipelineDialog: () => null,
}));
vi.mock("@/components/kanban/EditLeadDialog", () => ({ EditLeadDialog: () => null }));
vi.mock("@/components/kanban/TransferToOrganizationDialog", () => ({
  TransferToOrganizationDialog: () => null,
}));
vi.mock("@/hooks/kanban/usePodeTransferirEntreEmpresas", () => ({
  usePodeTransferirEntreEmpresas: () => false,
}));

const LEAD = {
  id: "l-1",
  title: "Pedido da ACME",
  status: "open",
  stage_id: "pago",
  owner_user_id: null,
  owner_agent_id: null,
} as unknown as Lead;

function etapa(id: string, marca: { is_won?: boolean; is_lost?: boolean } = {}): Stage {
  return { id, name: id, is_won: false, is_lost: false, ...marca } as unknown as Stage;
}

function renderMenu(etapas: Stage[]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <KanbanCardActions lead={LEAD} pipelineId="p-1" etapas={etapas} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  get.mockReset();
  get.mockResolvedValue({ data: [] });
});

const DESFECHOS = ["Marcar como ganho", "Marcar como ganho parcial", "Marcar como perdido"];

describe("card no funil sem ganho nem perda (Pedidos)", () => {
  it("não oferece nenhum dos três desfechos", async () => {
    const user = userEvent.setup();
    renderMenu([etapa("pago"), etapa("enviado"), etapa("cancelado")]);
    await user.click(screen.getByRole("button", { name: "Ações do negócio" }));
    await screen.findByRole("menuitem", { name: "Excluir" });
    for (const nome of DESFECHOS) expect(screen.queryByRole("menuitem", { name: nome })).toBeNull();
  });

  it("no funil com etapa de ganho e de perda (a Cotação) os três continuam", async () => {
    const user = userEvent.setup();
    renderMenu([
      etapa("enviada"),
      etapa("aprovada", { is_won: true }),
      etapa("recusada", { is_lost: true }),
    ]);
    await user.click(screen.getByRole("button", { name: "Ações do negócio" }));
    for (const nome of DESFECHOS)
      expect(await screen.findByRole("menuitem", { name: nome })).toBeTruthy();
  });
});
