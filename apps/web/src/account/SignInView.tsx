export function SignInView({
  logoutState,
  loading,
  logout,
  openRooms,
}: {
  logoutState: "idle" | "pending" | "failed";
  loading: boolean;
  logout: () => Promise<void>;
  openRooms: () => void;
}) {
  return (
    <section className="signin entry" aria-labelledby="signin-title">
      <h1 id="signin-title">Chats that stay.</h1>
      <p>
        Sign in to start a direct or group conversation and keep your message
        history.
      </p>
      {logoutState === "pending" ? (
        <p role="status">Signing out…</p>
      ) : logoutState === "failed" ? (
        <button type="button" className="primary" onClick={() => void logout()}>
          Retry sign out
        </button>
      ) : loading ? (
        <p role="status">Checking your session…</p>
      ) : (
        <a className="primary" href="/auth/login">
          Continue with Google
        </a>
      )}
      <button type="button" className="quiet" onClick={openRooms}>
        Try a guest room
      </button>
    </section>
  );
}
