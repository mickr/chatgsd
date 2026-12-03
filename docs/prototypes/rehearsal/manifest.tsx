import React, { useState } from "react";
import { defineCatalog, type Spec } from "@json-render/core";
import { defineRegistry, JSONUIProvider, Renderer } from "@json-render/react";
import { schema } from "@json-render/react/schema";
import { z } from "zod";

const source = [
  "| Trip | Destination | Booked | Capacity |",
  "| --- | --- | ---: | ---: |",
  "| F12 | North Station | 18 | 20 |",
  "| F14 | East Market | 8 | 12 |",
  "| F16 | Harbor Point | 16 | 16 |",
].join("\n");
const trip = z.object({ trip: z.string(), destination: z.string(), booked: z.number().int().nonnegative(), capacity: z.number().int().positive() });
const catalog = defineCatalog(schema, { components: {
  SeatBoard: { props: z.object({ trips: z.array(trip) }), description: "Compare open seats on the trips in a Markdown table." },
}, actions: {} });

function seatBoard(markdown: string): Spec | null {
  const rows = markdown.trim().split(/\r?\n/).map(line =>
    line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(cell => cell.trim()));
  const [head, divider, ...body] = rows;
  const fields = ["trip", "destination", "booked", "capacity"].map(name => head.findIndex(h => h.toLowerCase() === name));
  if (head.length !== 4 || fields.includes(-1) || divider?.length !== 4 || !divider.every(cell => /^:?-{3,}:?$/.test(cell)) || !body.length) return null;
  const trips = [];
  for (const cells of body) {
    const [id, destination, booked, capacity] = fields.map(i => cells[i]);
    if (cells.length !== 4 || !id || !destination || !/^\d+$/.test(booked) || !/^\d+$/.test(capacity)) return null;
    const values = {trip:id, destination, booked:Number(booked), capacity:Number(capacity)};
    if (!Number.isSafeInteger(values.capacity) || values.capacity < 1 || !Number.isSafeInteger(values.booked)) return null;
    trips.push(values);
  }
  return { root:"board", elements:{board:{type:"SeatBoard", props:{trips}}} };
}

const { registry } = defineRegistry(catalog, {components:{
  SeatBoard: ({props}) => {
    const [party, setParty] = useState(1);
    return <div className="seat-board"><label>Seats needed <select value={party} onChange={e => setParty(Number(e.target.value))}>
      {[1,2,3,4,5,6].map(n=><option key={n}>{n}</option>)}</select></label>
      <ul>{props.trips.map((t,i) => {
        const free = t.capacity - t.booked;
        return <li key={i}><div><small>{t.trip}</small><b>{t.destination}</b></div>
          <meter min="0" max={t.capacity} value={Math.min(t.booked,t.capacity)} aria-label={t.destination + " booked seats"}/>
          <span className={free>=party?"fits":"short"}>{free<0 ? -free + " overbooked" : free===0 ? "Full" : free>=party ? free+" open · fits" : free+" open · too few"}</span>
        </li>;
      })}</ul></div>;
  },
}});

export function Manifest() {
  const [markdown, edit] = useState(source);
  const [view, setView] = useState<"source"|"board">("board");
  const spec = seatBoard(markdown);
  return <section className="manifest" aria-label="Sample departures">
    <div className="view-head"><h2>Sample departures</h2><div role="group" aria-label="View sample departures">
      <button aria-pressed={view==="source"} onClick={()=>setView("source")}>Markdown</button>
      <button aria-pressed={view==="board"} disabled={!spec} onClick={()=>setView("board")}>Seat board</button>
    </div></div>
    {view==="board" && spec ? <JSONUIProvider registry={registry}><Renderer spec={spec} registry={registry}/></JSONUIProvider>
      : <><textarea aria-label="Departures Markdown" spellCheck={false} value={markdown} onChange={e=>edit(e.target.value)}/>
        {!spec && <small>Seat board needs Trip, Destination, Booked, and Capacity columns with whole seat counts.</small>}</>}
  </section>;
}
