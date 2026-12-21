import { Box, CircularProgress, Typography } from "@mui/material";
import { useTranslation } from "react-i18next";

export const SuggestionLoadingStatus = () => {
  const { t } = useTranslation("playground");
  return (
    <Box role="status" aria-live="polite" sx={{
      position: "fixed", inset: 0, p: 4, display: "flex",
      gap: 2, alignItems: "center", justifyContent: "center",
    }}>
      <CircularProgress size={24} aria-hidden="true" />
      <Typography>{t("suggestion.loading")}</Typography>
    </Box>
  );
};
