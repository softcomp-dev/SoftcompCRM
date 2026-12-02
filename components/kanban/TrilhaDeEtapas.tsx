"use client";

import { useT } from "@/hooks/i18n/useT";
import { cn } from "@/lib/utils";
import type { Stage } from "@/lib/kanban/types";

/**
 * A TRILHA DE ETAPAS NO TOPO DA PÁGINA DO NEGÓCIO.
 *
 * O seletor do cabeçalho (`EtapaNoDossie`) responde "em que etapa está?"; a
 * trilha responde a pergunta que vem logo depois — "quanto falta?". As etapas
 * aparecem em sequência, as já percorridas preenchidas, a atual destacada.
 *
 * Quem move é QUEM CHAMA (`onMudar`), exatamente como no seletor: no quadro é o
 * `aoMoverPelaLista`, então campos obrigatórios, motivo de perda e trava de
 * `updated_at` são os mesmos do arrasto. Esta peça não decide nada sozinha.
 *
 * Sem permissão de mover, as etapas viram texto — um botão que recusa no
 * clique seria pior que nenhum (a mesma régua do seletor).
 *
 * `is_won`/`is_lost` são opcionais porque o dossiê recebe `Pick<Stage, "id" |
 * "name">` de quem ainda não tem a etapa inteira; ausentes, a etapa é pintada
 * como as outras.
 */
export type EtapaDaTrilha = Pick<Stage, "id" | "name"> & Partial<Pick<Stage, "is_won" | "is_lost">>;

export function TrilhaDeEtapas({
  etapaAtual,
  etapas,
  podeMover,
  onMudar,
}: {
  etapaAtual: string;
  etapas: EtapaDaTrilha[];
  podeMover: boolean;
  onMudar: (stageId: string) => void;
}) {
  const t = useT();
  if (etapas.length === 0) return null;

  const indiceAtual = etapas.findIndex((e) => e.id === etapaAtual);
  const atual = indiceAtual >= 0 ? etapas[indiceAtual] : undefined;

  return (
    <nav aria-label={t("Etapas do funil")} className="overflow-x-auto" data-testid="trilha-de-etapas">
      <ol className="flex min-w-max items-stretch">
        {etapas.map((etapa, i) => {
          const ehAtual = i === indiceAtual;
          const percorrida = indiceAtual >= 0 && i < indiceAtual;
          // A cor da etapa ATUAL diz o desfecho: ganho em verde, perda em
          // vermelho. As percorridas seguem o tom da atual, para a trilha
          // inteira contar a mesma história.
          const tom = atual?.is_lost ? "perda" : atual?.is_won ? "ganho" : "andamento";
          const preenchida = ehAtual || percorrida;
          const classes = cn(
            "relative flex h-9 min-w-32 flex-1 items-center justify-center px-6 text-xs font-medium whitespace-nowrap",
            // A seta: a primeira etapa não tem o entalhe da esquerda.
            i === 0
              ? "[clip-path:polygon(0_0,calc(100%-12px)_0,100%_50%,calc(100%-12px)_100%,0_100%)]"
              : "[clip-path:polygon(0_0,calc(100%-12px)_0,100%_50%,calc(100%-12px)_100%,0_100%,12px_50%)]",
            i > 0 && "-ml-1.5",
            !preenchida && "bg-surface-elevated text-text-muted",
            preenchida && tom === "andamento" && "bg-accent text-accent-foreground",
            preenchida && tom === "ganho" && "bg-success text-white",
            preenchida && tom === "perda" && "bg-error text-white",
            percorrida && "opacity-80",
            ehAtual && "font-semibold",
          );
          return (
            <li key={etapa.id} className="flex flex-1" aria-current={ehAtual ? "step" : undefined}>
              {podeMover && !ehAtual ? (
                <button
                  type="button"
                  onClick={() => onMudar(etapa.id)}
                  className={cn(
                    classes,
                    "cursor-pointer transition-[filter] duration-fast hover:brightness-95 focus-visible:outline-2 focus-visible:outline-offset-[-4px] focus-visible:outline-ring",
                  )}
                >
                  {etapa.name}
                </button>
              ) : (
                <span className={classes}>{etapa.name}</span>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
