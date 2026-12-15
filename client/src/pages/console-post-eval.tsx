import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Copy, MoreHorizontal, Plus, RotateCcw } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { fleetSummaryText, releasedOftenText, scorerUnavailableText } from "@/lib/post-eval-status";
import type { ManagedPostEvalWorker, PostEvalQueue, PostEvalWorker } from "@shared/post-eval";
import { VOICE_MAX_RELEASES } from "@shared/voice-naturalness";

const fleetPath = "/api/post-eval/workers";
const adminPath = "/api/admin/post-eval/workers";
const queuePath = "/api/admin/post-eval/queue";
const labels = { online: "Online", busy: "Scoring", offline: "Offline", "scorer-unavailable": "Scorer unavailable" };

type Change =
  | { action: "create"; name: string }
  | { action: "rotate" | "revoke"; worker: ManagedPostEvalWorker }
  | { action: "set-enabled"; worker: ManagedPostEvalWorker; enabled: boolean };
type IssuedToken = { name: string; token: string };

export default function ConsolePostEval({ isAdmin, userId }: { isAdmin: boolean; userId: string }) {
  const { toast } = useToast();
  const path = isAdmin ? adminPath : fleetPath;
  const { data: workers, isLoading, isError, refetch } = useQuery<PostEvalWorker[]>({
    queryKey: [path, userId],
    queryFn: async () => (await apiRequest("GET", path)).json(),
    refetchInterval: 15000,
    refetchOnMount: "always",
  });
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [confirm, setConfirm] = useState<Extract<Change, { action: "rotate" | "revoke" }> | null>(null);
  const [issued, setIssued] = useState<IssuedToken | null>(null);

  const change = useMutation({
    mutationFn: async (input: Change) => {
      const response = input.action === "create"
        ? await apiRequest("POST", adminPath, { name: input.name })
        : await apiRequest("PATCH", `${adminPath}/${input.worker.id}`, {
            action: input.action,
            enabled: input.action === "set-enabled" ? input.enabled : undefined,
          });
      if (input.action === "create" || input.action === "rotate") setIssued(await response.json());
    },
    onSuccess: () => {
      setCreating(false);
      setName("");
      setConfirm(null);
      void queryClient.invalidateQueries({ queryKey: [adminPath] });
      void queryClient.invalidateQueries({ queryKey: [fleetPath] });
    },
    onError: (error: Error) => {
      toast({ title: "Could not update Post-Eval worker", description: error.message, variant: "destructive" });
    },
  });

  const queue = useQuery<PostEvalQueue>({
    queryKey: [queuePath, userId],
    queryFn: async () => (await apiRequest("GET", queuePath)).json(),
    enabled: isAdmin,
    refetchInterval: 15000,
  });
  const released = releasedOftenText(queue.data?.releasedOften ?? null);
  // Enabled workers only: an admin's list also has disabled ones.
  const fleetSummary = workers ? fleetSummaryText(workers.filter((worker) => (worker as ManagedPostEvalWorker).enabled !== false)) : null;
  const retry = useMutation({
    mutationFn: async () => (await apiRequest("POST", `${queuePath}/retry-failed`)).json() as Promise<{ requeued: number }>,
    onSuccess: ({ requeued }) => {
      toast({ title: requeued === 1 ? "Requeued 1 scoring job" : `Requeued ${requeued} scoring jobs` });
      void queryClient.invalidateQueries({ queryKey: [queuePath] });
    },
    onError: (error: Error) => {
      toast({ title: "Could not requeue failed scoring jobs", description: error.message, variant: "destructive" });
    },
  });

  return <div className="space-y-6">
    <div>
      <h1 className="text-2xl font-bold">Post-Eval</h1>
      <p className="text-muted-foreground">Vox-managed workers assess agent voice naturalness after the live evaluation.</p>
    </div>

    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3 space-y-0">
        <div className="space-y-1">
          <CardTitle>Vox-managed workers</CardTitle>
          <CardDescription>Core routes eligible recordings to this fleet by default.</CardDescription>
        </div>
        {isAdmin && <Button onClick={() => setCreating(true)}>
          <Plus className="mr-2 h-4 w-4" /> Create worker
        </Button>}
      </CardHeader>
      <CardContent>
        {isLoading ? <p className="text-sm text-muted-foreground">Loading workers...</p>
          : isError ? <div role="alert" className="flex items-center gap-3 text-sm">
            <span>Could not load workers.</span>
            <Button size="sm" variant="outline" onClick={() => void refetch()}>Retry</Button>
          </div>
          : !workers?.length ? <p className="text-sm text-muted-foreground">
            {isAdmin ? "No workers have been created." : "No Vox-managed workers are enabled."}
          </p>
          : <>{fleetSummary && <p className="mb-4 text-sm text-amber-600 dark:text-amber-400" data-testid="post-eval-fleet-summary">
            {fleetSummary}
          </p>}<Table>
            <TableHeader><TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Status</TableHead>
              {isAdmin && <><TableHead>Last seen</TableHead><TableHead className="text-right">Actions</TableHead></>}
            </TableRow></TableHeader>
            <TableBody>{workers.map((worker) => {
              const managed = isAdmin ? worker as ManagedPostEvalWorker : undefined;
              const label = managed && !managed.hasToken ? "Token revoked"
                : managed && !managed.enabled ? "Disabled" : labels[worker.status];
              const scorer = scorerUnavailableText(worker);
              return <TableRow key={worker.id}>
                <TableCell className="font-medium">{worker.name}</TableCell>
                <TableCell>{scorer
                  ? <span className="text-sm text-amber-600 dark:text-amber-400" data-testid={`post-eval-worker-status-${worker.id}`}>{scorer}</span>
                  : <Badge variant={label === "Online" || label === "Scoring" ? "outline" : "secondary"}
                    data-testid={`post-eval-worker-status-${worker.id}`}>{label}</Badge>}</TableCell>
                {managed && <>
                  <TableCell className="whitespace-nowrap text-sm text-muted-foreground">
                    {managed.lastSeenAt ? new Date(managed.lastSeenAt).toLocaleString() : "Never"}
                  </TableCell>
                  <TableCell className="text-right">
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button size="icon" variant="ghost" aria-label={`Manage ${worker.name}`} disabled={change.isPending}>
                          <MoreHorizontal className="h-4 w-4" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        {managed.hasToken && <DropdownMenuItem onSelect={() =>
                          change.mutate({ action: "set-enabled", worker: managed, enabled: !managed.enabled })
                        }>{managed.enabled ? "Disable worker" : "Enable worker"}</DropdownMenuItem>}
                        <DropdownMenuItem onSelect={() => setConfirm({ action: "rotate", worker: managed })}>
                          {managed.hasToken ? "Rotate token" : "Issue new token"}
                        </DropdownMenuItem>
                        {managed.hasToken && <DropdownMenuItem onSelect={() => setConfirm({ action: "revoke", worker: managed })}>
                          Revoke token
                        </DropdownMenuItem>}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </TableCell>
                </>}
              </TableRow>;
            })}</TableBody>
          </Table></>}
      </CardContent>
    </Card>

    {isAdmin && <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3 space-y-0">
        <div className="space-y-1">
          <CardTitle>Agent voice naturalness queue</CardTitle>
          <CardDescription>
            A job fails after three attempts that fail on its own recording. Outages of Sonda or artifact storage do not count;
            workers return those jobs to the queue, which holds each one back longer every time (up to an hour), and a job
            returned {VOICE_MAX_RELEASES} times, after about 14 hours of failures, fails as well.
          </CardDescription>
        </div>
        <Button variant="outline" onClick={() => retry.mutate()} disabled={retry.isPending || !queue.data?.failed}>
          <RotateCcw className="mr-2 h-4 w-4" /> Retry failed
        </Button>
      </CardHeader>
      <CardContent>
        {queue.isError ? <p role="alert" className="text-sm">Could not load the queue.</p>
          : <dl className="grid grid-cols-3 gap-4 text-sm sm:max-w-md">
            {([["Queued", "queued"], ["Scoring", "running"], ["Failed", "failed"]] as const).map(([label, key]) =>
              <div key={key}>
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="text-2xl font-semibold tabular-nums" data-testid={`post-eval-queue-${key}`}>{queue.data?.[key] ?? "–"}</dd>
              </div>)}
          </dl>}
        {!queue.isError && released && <p className="mt-4 text-sm text-amber-600 dark:text-amber-400" data-testid="post-eval-queue-released">
          {released}
        </p>}
      </CardContent>
    </Card>}

    {isAdmin && <>
      <Dialog open={creating} onOpenChange={(open) => { if (!change.isPending) setCreating(open); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Create Post-Eval worker</DialogTitle>
            <DialogDescription>Core will issue a token for this deployment and enable the worker.</DialogDescription>
          </DialogHeader>
          <form className="space-y-4" onSubmit={(event) => {
            event.preventDefault();
            if (name.trim() && !change.isPending) change.mutate({ action: "create", name });
          }}>
            <div className="space-y-1">
              <Label htmlFor="post-eval-worker-name">Worker name</Label>
              <Input id="post-eval-worker-name" value={name} onChange={(event) => setName(event.target.value)} maxLength={80} required />
            </div>
            <DialogFooter><Button type="submit" disabled={!name.trim() || change.isPending}>Create worker</Button></DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={confirm !== null} onOpenChange={(open) => { if (!open && !change.isPending) setConfirm(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{confirm?.action === "revoke" ? "Revoke worker token" : "Issue worker token"}</DialogTitle>
            <DialogDescription>
              {confirm?.worker.name} will lose access with its current token. Core will requeue any work it holds.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirm(null)} disabled={change.isPending}>Cancel</Button>
            <Button variant={confirm?.action === "revoke" ? "destructive" : "default"} disabled={change.isPending}
              onClick={() => { if (confirm) change.mutate(confirm); }}>
              {confirm?.action === "revoke" ? "Revoke token" : "Issue token"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {issued && <Dialog open onOpenChange={(open) => { if (!open) setIssued(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Worker token for {issued.name}</DialogTitle>
            <DialogDescription>Set this value as VOX_SONDAD_TOKEN in the worker env file. This token is shown once.</DialogDescription>
          </DialogHeader>
          <div className="flex items-center gap-2">
            <Input aria-label="Worker token" value={issued.token} readOnly autoComplete="off" className="font-mono" />
            <Button variant="outline" size="icon" aria-label="Copy token" onClick={async () => {
              try {
                await navigator.clipboard.writeText(issued.token);
                toast({ title: "Token copied" });
              } catch {
                toast({ title: "Copy the value from the token field", variant: "destructive" });
              }
            }}><Copy className="h-4 w-4" /></Button>
          </div>
        </DialogContent>
      </Dialog>}
    </>}
  </div>;
}
