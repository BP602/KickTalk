import "@assets/styles/components/ErrorBoundary.scss";
import { recordRuntimeFailure } from "../telemetry/runtimeFailures";
import { Component } from "react";
import { Button, IconButton } from "@carbon/react";

class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = {
      hasError: false,
      error: null,
      errorInfo: null,
      showDialog: false,
      copySuccess: false,
    };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true };
  }

  componentDidCatch(error, errorInfo) {
    this.setState({ error, errorInfo });
    console.error("Error caught by ErrorBoundary:", error, errorInfo);
    recordRuntimeFailure('react_render', error);
  }

  handleShowDialog = () => {
    this.setState({ showDialog: true });
  };

  handleCloseDialog = () => {
    this.setState({ showDialog: false });
  };

  handleCopyErrors = async () => {
    const { error, errorInfo } = this.state;
    const errorText = `Error: ${error?.toString()}\n\nStack Trace:\n${errorInfo?.componentStack || ""}`;

    try {
      await navigator.clipboard.writeText(errorText);
      this.setState({ copySuccess: true });
      setTimeout(() => this.setState({ copySuccess: false }), 2000);
    } catch (err) {
      console.error("Failed to copy error details:", err);
    }
  };

  handleReload = () => {
    window.location.reload();
  };

  render() {
    if (this.state.hasError) {
      return (
        <div className="errorBoundary">
          <div className="errorBoundaryContent">
            <h1>Something went wrong</h1>
            <p>An error occurred while rendering the application.</p>

            <div className="errorBoundaryActions">
              <Button kind="secondary" size="sm" onClick={this.handleShowDialog} aria-expanded={this.state.showDialog}>
                Show Error Details
              </Button>
              <Button kind="primary" size="sm" onClick={this.handleReload}>
                Reload App
              </Button>
            </div>

            {this.state.showDialog && (
              <div className="errorDialog">
                <div className="errorDialogHeader">
                  <h2>Error Details</h2>
                  <IconButton kind="ghost" size="sm" label="×" align="top-end" autoAlign onClick={this.handleCloseDialog}>
                    <span aria-hidden="true">&times;</span>
                  </IconButton>
                </div>

                <div className="errorDialogContent">
                  <div className="errorDialogContentText">
                    {this.state.error?.toString()}
                    {"\n"}
                    {this.state.errorInfo?.componentStack}
                  </div>
                </div>

                <div className="errorDialogFooter">
                  <Button kind="secondary" size="sm" onClick={this.handleCopyErrors}>
                    {this.state.copySuccess ? "Copied!" : "Copy Error"}
                  </Button>
                </div>
              </div>
            )}
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

export default ErrorBoundary;
