import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/i18n/useT", () => ({ useT: () => (chave: string) => chave }));

import { TrilhaDeEtapas } from "./TrilhaDeEtapas";

const ETAPAS = [
  { id: "s-1", name: "Novo" },
  { id: "s-2", name: "Proposta" },
  { id: "s-3", name: "Ganho", is_won: true },
  { id: "s-4", name: "Perdido", is_lost: true },
];

describe("a trilha de etapas da página do negócio", () => {
  it("marca a etapa atual e mostra todas na ordem do funil", () => {
    render(<TrilhaDeEtapas etapaAtual="s-2" etapas={ETAPAS} podeMover onMudar={() => undefined} />);
    const itens = screen.getAllByRole("listitem");
    expect(itens.map((i) => i.textContent)).toEqual(["Novo", "Proposta", "Ganho", "Perdido"]);
    expect(itens[1]).toHaveAttribute("aria-current", "step");
    expect(itens[0]).not.toHaveAttribute("aria-current");
  });

  it("clicar numa etapa pede a mudança a quem chama — a trilha não move sozinha", async () => {
    const onMudar = vi.fn();
    render(<TrilhaDeEtapas etapaAtual="s-1" etapas={ETAPAS} podeMover onMudar={onMudar} />);
    await userEvent.click(screen.getByRole("button", { name: "Perdido" }));
    expect(onMudar).toHaveBeenCalledWith("s-4");
  });

  it("a etapa atual não é botão: mover para onde já está não faz nada", () => {
    render(<TrilhaDeEtapas etapaAtual="s-1" etapas={ETAPAS} podeMover onMudar={() => undefined} />);
    expect(screen.queryByRole("button", { name: "Novo" })).not.toBeInTheDocument();
  });

  it("sem permissão de mover, nenhuma etapa é clicável", () => {
    render(<TrilhaDeEtapas etapaAtual="s-1" etapas={ETAPAS} podeMover={false} onMudar={() => undefined} />);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.getByText("Proposta")).toBeInTheDocument();
  });

  it("funil sem etapas não desenha faixa vazia", () => {
    const { container } = render(
      <TrilhaDeEtapas etapaAtual="s-1" etapas={[]} podeMover onMudar={() => undefined} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
