import { profileBadge } from "./badges.js";
import React, { useEffect, useRef, useState } from "react";
import { ChevronRight, Globe2, MapPin } from "lucide-react";

export function DiscussionsPanel({
  mode, state, self, notice, online, locationOn, locationBusy,
  toggleLocation, send, openCreate, invited, clearInvite, callNearby,
}) {
  const [title, setTitle] = useState("");
  const [listed, setListed] = useState(true);
  const { rooms, requested, nearby } = state;
  const contacts = nearby.filter((person) => person.id !== self);
  const showingAvatars = mode === "nearby" && locationOn && contacts.length > 0;
  const results = useRef(null);
  useEffect(() => {
    if (!showingAvatars) return;
    const frame = requestAnimationFrame(() => results.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [showingAvatars]);
  if (showingAvatars) {
    return (
      <section ref={results} tabIndex={-1} className="nearby-avatars" aria-label="Nearby results">
        {contacts.map((person) => (
          <button key={person.id} type="button" className="nearby-avatar"
            aria-label={`Voice chat with ${person.name}`} disabled={!online}
            onClick={() => callNearby(person)}>
            <img src={profileBadge(person)} alt="" width="96" height="96" />
          </button>
        ))}
        <div className="nearby-privacy">
          <button type="button" onClick={toggleLocation}>Hide my location</button>
        </div>
      </section>
    );
  }
  return (
    <div className="discussion-panel">
      {!online && <p role="status">Reconnecting to Batchit…</p>}
      {notice && <p className="notice" role="status">{notice}</p>}
      {mode === "create" && (
          <section aria-labelledby="discussion-create">
            <h3 id="discussion-create">Create a voice room</h3>
            <form onSubmit={(event) => {
              event.preventDefault();
              send({ type: "discussion-create", title, listed });
            }}>
              <label htmlFor="discussion-title">Discussion topic</label>
              <input id="discussion-title" value={title} maxLength={70} onChange={(event) => setTitle(event.target.value)} placeholder="What would you like to discuss?" required />
              <label className="check-option">
                <input type="checkbox" checked={listed} onChange={(event) => setListed(event.target.checked)} />
                List this room publicly
              </label>
              <button className="primary" disabled={!online || !title.trim()}>Create room</button>
            </form>
          </section>
      )}
      {mode === "public" && (
          <section aria-labelledby="public-discussions">
            <div className="discussion-heading">
              <h3 id="public-discussions"><Globe2 size={17} /> Public voice rooms</h3>
              <button type="button" className="primary" onClick={openCreate} disabled={!online}>Create Room</button>
            </div>
            {(() => {
              const entries = new Map([...rooms, ...[requested, invited].filter(Boolean)].map((item) => [item.id, item]));
              return entries.size ? [...entries.values()].map((item) => (
                <div className="discussion-person" key={item.id}>
                  <div><img className="profile-mini" src={profileBadge(item.admin)} alt="" /><strong>{item.title}</strong><small>Hosted by {item.admin.name}</small></div>
                  <button onClick={() => { send({ type: "discussion-join", room: item.id }); clearInvite?.(); }}>
                    {invited?.id === item.id ? "Accept voice invite" : "Request to join"} <ChevronRight size={14} />
                  </button>
                </div>
              )) : <p>No public rooms are open.</p>;
            })()}
          </section>

      )}
      {mode === "nearby" && <>
      <section aria-labelledby="discussion-nearby">
        <h3 id="discussion-nearby"><MapPin size={17} /> People within 4 km</h3>
        <p>Share approximate location to appear to others nearby. Other users cannot see your coordinates.</p>
        <button onClick={toggleLocation} disabled={!online || locationBusy} aria-pressed={locationOn}>
          {locationBusy ? "Searching…" : locationOn ? "Hide my location" : "Try location again"}
        </button>
        {locationBusy && <p role="status">Searching for people within 4 km…</p>}
        {!locationBusy && locationOn && nearby.length === 0 && <p role="status">Searching… No one is nearby yet.</p>}
      </section>
      </>}
    </div>
  );
}
