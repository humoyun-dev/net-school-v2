namespace NetSchool.Student.Windows;

// "Ekraningiz sinfga ko'rsatilmoqda" belgisi (ADR 0020): o'quvchidan rozilik so'ralmaydi, shuning uchun u parol terayotganini butun sinf
// ko'rayotganidan bexabar qolmasligi kerak. Yuqori o'ng burchakda, eng ustda, fokus olmaydi va sichqonchani o'tkazadi (`WS_EX_TRANSPARENT`
// emas, `WM_NCHITTEST = HTTRANSPARENT`: ostidagi tugmalar bosiladi). Chizilishi `RenderConfirm` bilan tasdiqlanadi va shundan keyingina ekran
// olinadi; yo'qolsa uzatish darhol to'xtaydi. Oyna `RecordingIndicator` bilan bitta (yozuv belgisi bilan bir xil qoidalar), faqat matn boshqa.
internal sealed class PresentIndicator(Strings strings, Rectangle? area = null) : RecordingIndicator(strings, area, "showPresenting");
