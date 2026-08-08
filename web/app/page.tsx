"use client";

import { useEffect, useMemo, useState } from "react";

type Showtime = {
  id: number;
  starts_at: string;
  price: string;
  theatre_id: number;
  theatre_name: string;
};

type Movie = {
  id: number;
  title: string;
  description: string;
  duration_minutes: number;
  showtimes: Showtime[];
};

type Seat = {
  id: number;
  row_label: string;
  seat_number: number;
  seat_type: string;
  status: "AVAILABLE" | "HELD" | "BOOKED";
};

type SeatMap = {
  showtime_id: number;
  movie_title: string;
  theatre_name: string;
  starts_at: string;
  price: string;
  seats: Seat[];
};

type Hold = {
  hold_id: string;
  expires_at: string;
  ttl_seconds: number;
};

type Payment = {
  payment_id: string;
  booking_ref: string;
  status: string;
  booking_confirmed: boolean;
};

const api = "/backend/api/v1";

async function jsonRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const body = await response.json();
  if (!response.ok) throw new Error(body.detail || body.error || `Request failed (${response.status})`);
  return body as T;
}

export default function Home() {
  const [movies, setMovies] = useState<Movie[]>([]);
  const [showtimeId, setShowtimeId] = useState<number | null>(null);
  const [seatMap, setSeatMap] = useState<SeatMap | null>(null);
  const [selectedSeat, setSelectedSeat] = useState<number | null>(null);
  const [email, setEmail] = useState("guest@example.com");
  const [hold, setHold] = useState<Hold | null>(null);
  const [payment, setPayment] = useState<Payment | null>(null);
  const [message, setMessage] = useState("Choose a showtime.");
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [phone, setPhone] = useState("+8801700000000");
  const [otpRef, setOtpRef] = useState("");
  const [otpCode, setOtpCode] = useState("");

  useEffect(() => {
    jsonRequest<Movie[]>(`${api}/movies`)
      .then(setMovies)
      .catch((error) => setMessage(error.message));
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, []);

  async function loadSeats(id: number) {
    setBusy(true);
    setShowtimeId(id);
    setSelectedSeat(null);
    setHold(null);
    setPayment(null);
    try {
      setSeatMap(await jsonRequest<SeatMap>(`${api}/showtimes/${id}/seats`));
      setMessage("Choose an available seat.");
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function holdSeat() {
    if (!showtimeId || !selectedSeat) return;
    setBusy(true);
    try {
      const result = await jsonRequest<Hold>(`${api}/showtimes/${showtimeId}/holds`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ seat_id: selectedSeat, customer_email: email }),
      });
      setHold(result);
      setMessage(`Seat held for ${result.ttl_seconds} seconds. Pay before it expires.`);
      await refreshSeats();
    } catch (error) {
      setMessage((error as Error).message);
      await refreshSeats();
    } finally {
      setBusy(false);
    }
  }

  async function refreshSeats() {
    if (showtimeId) setSeatMap(await jsonRequest<SeatMap>(`${api}/showtimes/${showtimeId}/seats`));
  }

  async function pay() {
    if (!hold) return;
    setBusy(true);
    try {
      const accepted = await jsonRequest<{ payment_id: string; booking_ref: string; status: string }>(`${api}/pay`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hold_id: hold.hold_id, currency: "BDT" }),
      });
      setPayment({ ...accepted, booking_confirmed: false });
      setMessage("Payment queued. Waiting for the gateway callback…");
      pollPayment(accepted.payment_id);
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function pollPayment(id: string) {
    const timer = window.setInterval(async () => {
      try {
        const current = await jsonRequest<Payment>(`${api}/payments/${id}`);
        setPayment(current);
        if (["SUCCEEDED", "FAILED", "INITIATION_FAILED", "SUCCEEDED_NO_HOLD", "CONFLICT_REFUND_REQUIRED"].includes(current.status)) {
          window.clearInterval(timer);
          setMessage(
            current.status === "SUCCEEDED"
              ? `Confirmed — booking ${current.booking_ref}`
              : `Payment ended as ${current.status}.`,
          );
          await refreshSeats();
        }
      } catch (error) {
        window.clearInterval(timer);
        setMessage((error as Error).message);
      }
    }, 1000);
  }

  async function sendOtp() {
    try {
      const result = await jsonRequest<{ ref: string; status: string }>(`${api}/otp/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone }),
      });
      setOtpRef(result.ref);
      setMessage(`OTP queued (${result.ref}). Enter the code when it arrives.`);
    } catch (error) {
      setMessage((error as Error).message);
    }
  }

  async function verifyOtp() {
    try {
      const result = await jsonRequest<{ verified: boolean; error?: string }>(`${api}/otp/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ref: otpRef, code: otpCode }),
      });
      setMessage(result.verified ? "OTP verified." : `OTP rejected: ${result.error}`);
    } catch (error) {
      setMessage((error as Error).message);
    }
  }

  const secondsLeft = useMemo(() => {
    if (!hold) return 0;
    return Math.max(0, Math.ceil((new Date(hold.expires_at).getTime() - now) / 1000));
  }, [hold, now]);

  return (
    <main>
      <h1>{process.env.NEXT_PUBLIC_APP_NAME || "CinemaSeat"}</h1>
      <p className="status">{message}</p>

      <section>
        <h2>1. Browse</h2>
        <div className="movies">
          {movies.map((movie) => (
            <article key={movie.id}>
              <h3>{movie.title}</h3>
              <p>{movie.description}</p>
              <small>{movie.duration_minutes} minutes</small>
              <div className="showtimes">
                {movie.showtimes.map((showtime) => (
                  <button key={showtime.id} onClick={() => loadSeats(showtime.id)}>
                    {showtime.theatre_name} · {new Date(showtime.starts_at).toLocaleString()} · ৳{showtime.price}
                  </button>
                ))}
              </div>
            </article>
          ))}
        </div>
      </section>

      {seatMap && (
        <section>
          <h2>2. Choose a seat</h2>
          <p>{seatMap.movie_title} at {seatMap.theatre_name}</p>
          <div className="screen">SCREEN</div>
          <div className="seats">
            {seatMap.seats.map((seat) => (
              <button
                key={seat.id}
                className={`${seat.status.toLowerCase()} ${selectedSeat === seat.id ? "selected" : ""}`}
                disabled={seat.status !== "AVAILABLE" || Boolean(hold)}
                onClick={() => setSelectedSeat(seat.id)}
                title={seat.status}
              >
                {seat.row_label}{seat.seat_number}
              </button>
            ))}
          </div>
          <div className="form-row">
            <input value={email} onChange={(event) => setEmail(event.target.value)} aria-label="Email" />
            <button disabled={!selectedSeat || busy || Boolean(hold)} onClick={holdSeat}>Hold seat</button>
          </div>
        </section>
      )}

      {hold && (
        <section>
          <h2>3. Pay</h2>
          <p>Hold: {hold.hold_id} · {secondsLeft}s left</p>
          <button disabled={busy || secondsLeft === 0 || Boolean(payment)} onClick={pay}>Pay ৳{seatMap?.price}</button>
          {payment && <p>Payment: {payment.status} · {payment.booking_ref}</p>}
        </section>
      )}

      <section>
        <h2>Optional OTP test</h2>
        <div className="form-row">
          <input value={phone} onChange={(event) => setPhone(event.target.value)} aria-label="Phone" />
          <button onClick={sendOtp}>Send OTP</button>
          <input value={otpCode} onChange={(event) => setOtpCode(event.target.value)} placeholder="Code" aria-label="OTP code" />
          <button disabled={!otpRef || !otpCode} onClick={verifyOtp}>Verify</button>
        </div>
      </section>
    </main>
  );
}

