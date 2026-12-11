import React from "react";
import { Button } from "@carbon/react";
import { GhostIcon } from "@phosphor-icons/react";
import "../../assets/styles/dialogs/AuthDialog.scss";

const Auth = () => {
  const handleAuthLogin = (type) => {
    switch (type) {
      case "kick":
        window.app.authDialog.auth({ type: "kick" });
        break;
      case "google":
        window.app.authDialog.auth({ type: "google" });
        break;
      case "apple":
        window.app.authDialog.auth({ type: "apple" });
        break;
      case "anonymous":
        window.app.authDialog.close();
        break;
      default:
        console.log("[Auth Login]: Invalid action requested");
    }
  };
  return (
    <div className="authLoginContainer">
      <div className="authLoginHeader">
        Sign in with your <br /> Kick account
      </div>
      <div className="authLoginOptions">
        <div className="authLoginOption">
          <p>Use username and password for login? Continue to Kick.com</p>
          <Button kind="primary" size="sm" className="authLoginButton kick" onClick={() => handleAuthLogin("kick")}>
            Login with Kick
            <span className="icon" role="img" aria-label="Kick" />
          </Button>
        </div>
        <div className="authLoginOption">
          <p>Already have a Kick account with Google or Apple login?</p>
          <Button kind="secondary" size="sm" className="authLoginButton google" onClick={() => handleAuthLogin("google")}>
            Login with Google
            <span className="icon" role="img" aria-label="Google" />
          </Button>
          <Button kind="secondary" size="sm" className="authLoginButton apple" onClick={() => handleAuthLogin("apple")}>
            Login with Apple
            <span className="icon" role="img" aria-label="Apple" />
          </Button>
        </div>
        <div className="authLoginOption">
          <Button kind="ghost" size="sm" className="authAnonymousButton" onClick={() => handleAuthLogin("anonymous")}>
            Continue anonymous
            <GhostIcon size={16} weight="fill" aria-hidden="true" />
          </Button>
        </div>
      </div>
      <p className="authDisclaimer">
        <strong>Disclaimer:</strong> We do <strong>NOT</strong> save any emails or passwords.
      </p>
    </div>
  );
};

export default Auth;
