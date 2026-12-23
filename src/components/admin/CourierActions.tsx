import { useState } from "react";
import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Check, ChevronDown, Loader2, MapPin, Package, Truck } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogTrigger, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { api } from "@/integrations/cloudflare/client";
import { courierInvoice } from "../../../shared/courierInvoice";

interface Order {
  id: string;
  status: string;
  customer_name?: string;
  total_amount?: number;
  courier_id?: string;
  courier_consignment_id?: string;
  courier_tracking_code?: string;
  courier_sent_at?: string;
}
type Booking = { courier: "steadfast" } | { courier: "pathao"; pathaoCityId: number; pathaoZoneId: number };

export default function CourierActions({ order }: { order: Order }) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [pathaoOpen, setPathaoOpen] = useState(false);
  const [city, setCity] = useState("");
  const [zone, setZone] = useState("");
  const invoice = courierInvoice(order.id);
  const mutationKey = ["dispatch", order.id];
  const busy = useIsMutating({ mutationKey }) > 0;
  const booking = useMutation({
    mutationKey,
    retry: false,
    mutationFn: async (details: Booking) => {
      const { data, error } = await api.functions.invoke("send-to-courier", {
        body: { orderId: order.id, ...details },
      });
      if (error) throw error;
      if (!data?.success || !data.consignmentId) throw new Error("বুকিং নিশ্চিত হয়নি। কুরিয়ার ড্যাশবোর্ড দেখুন।");
      return data;
    },
    onSuccess: (data, details) => {
      setOpen(false);
      client.setQueryData<Order[]>(["adminOrders"], rows => rows?.map(row => row.id !== order.id ? row : {
        ...row, status: "shipped", courier_id: data.courier || details.courier,
        courier_consignment_id: data.consignmentId, courier_tracking_code: data.trackingCode,
      }));
      toast.success(`#${invoice} · ${data.message} · ${data.trackingCode || data.consignmentId}`);
    },
    onError: error => toast.error(`#${invoice} · ${error.message}`),
    onSettled: () => client.invalidateQueries({ queryKey: ["adminOrders"] }),
  });

  const sent = order.courier_id || order.courier_consignment_id || order.courier_tracking_code || order.courier_sent_at;
  if (sent || booking.isSuccess) {
    const reference = order.courier_tracking_code || order.courier_consignment_id || booking.data?.trackingCode || booking.data?.consignmentId;
    return <div className="text-xs text-green-700">
      <span className="inline-flex items-center gap-1 font-semibold"><Check className="h-4 w-4" /> Sent · {order.courier_id || booking.variables?.courier}</span>
      <div className="select-all">{reference}</div>
    </div>;
  }
  if (!["pending", "confirmed", "processing"].includes(order.status)) return <span>—</span>;

  const send = (details: Booking) => {
    if (!client.isMutating({ mutationKey })) booking.mutate(details);
  };
  const valid = [city, zone].every(value => /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)));
  return (
    <Dialog open={open} onOpenChange={next => {
      setOpen(next);
      if (!next) {
        setPathaoOpen(false);
        setCity("");
        setZone("");
      }
    }}>
      <DialogTrigger asChild>
        <Button type="button" size="sm" disabled={busy} className="gap-2">
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Truck className="h-4 w-4" />}
          Send
        </Button>
      </DialogTrigger>
      <DialogContent className="w-[calc(100%-2rem)] max-w-sm max-h-[90dvh] overflow-y-auto rounded-2xl p-5 sm:rounded-2xl">
        <DialogHeader className="text-left">
          <DialogTitle className="flex items-center gap-2">
            <Truck className="h-5 w-5 text-primary" /> কুরিয়ারে পাঠান
          </DialogTitle>
          <DialogDescription>অর্ডার #{invoice} এর জন্য কুরিয়ার বেছে নিন</DialogDescription>
        </DialogHeader>
        {order.customer_name && (
          <div className="flex items-center justify-between gap-3 rounded-xl bg-muted px-4 py-3 text-sm">
            <span className="min-w-0 break-words font-medium">{order.customer_name}</span>
            {order.total_amount != null && <span className="shrink-0 font-semibold">COD ৳{order.total_amount}</span>}
          </div>
        )}
        <div className="grid gap-3">
          <Button type="button" disabled={busy} onClick={() => send({ courier: "steadfast" })}
            className="h-auto justify-start gap-3 rounded-xl bg-orange-600 p-3 text-white hover:bg-orange-700">
            <span className="rounded-lg bg-white/20 p-2"><Package className="h-5 w-5" /></span>
            <span className="text-base font-semibold">Send to Steadfast</span>
            {booking.isPending && booking.variables.courier === "steadfast"
              ? <Loader2 className="ml-auto h-5 w-5 animate-spin" /> : <ArrowRight className="ml-auto h-5 w-5" />}
          </Button>
          <Button type="button" variant="outline" disabled={busy} aria-expanded={pathaoOpen}
            onClick={() => setPathaoOpen(value => !value)}
            className="h-auto justify-start gap-3 rounded-xl border-red-200 p-3 text-red-700 hover:bg-red-50 hover:text-red-800">
            <span className="rounded-lg bg-red-50 p-2"><MapPin className="h-5 w-5" /></span>
            <span className="text-base font-semibold">Pathao</span>
            <ChevronDown className={`ml-auto h-5 w-5 transition-transform ${pathaoOpen ? "rotate-180" : ""}`} />
          </Button>
          {pathaoOpen && (
            <div className="grid grid-cols-2 gap-3 text-sm">
              <label>City ID<Input inputMode="numeric" value={city} onChange={event => setCity(event.target.value)} /></label>
              <label>Zone ID<Input inputMode="numeric" value={zone} onChange={event => setZone(event.target.value)} /></label>
              <Button type="button" disabled={busy || !valid} className="col-span-2 bg-red-600 text-white hover:bg-red-700"
                onClick={() => send({ courier: "pathao", pathaoCityId: Number(city), pathaoZoneId: Number(zone) })}>
                Send to Pathao
              </Button>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
