//+------------------------------------------------------------------+
//| JSON mínimo para los mensajes del coordinador: un objeto sin      |
//| objetos dentro. Cada valor es un texto, un número, verdadero o    |
//| falso, o una lista de ellos. Todo lo demás se rechaza.            |
//+------------------------------------------------------------------+

struct JsonField
{
   string key;
   string items[]; // un valor suelto es una lista de uno
};

class JsonObject
{
private:
   string    m_text;
   int       m_pos;
   bool      m_ok;
   JsonField m_fields[];

   ushort Peek() { return m_pos < StringLen(m_text) ? StringGetCharacter(m_text, m_pos) : (ushort)0; }

   void Spaces()
   {
      while(Peek() == ' ' || Peek() == '\t' || Peek() == '\r')
         m_pos++;
   }

   bool Take(const ushort wanted)
   {
      Spaces();
      if(Peek() != wanted)
         return false;
      m_pos++;
      return true;
   }

   bool ReadText(string &value)
   {
      value = "";
      if(!Take('"'))
         return false;
      int start = m_pos;
      while(m_pos < StringLen(m_text))
      {
         ushort c = Peek();
         if(c != '"' && c != '\\')
         {
            m_pos++;
            continue;
         }
         value += StringSubstr(m_text, start, m_pos - start);
         m_pos++;
         if(c == '"')
            return true;
         ushort escaped = Peek();
         m_pos++;
         if(escaped == 'n' || escaped == 'r' || escaped == 't')
            value += " ";
         else if(escaped == '"')
            value += "\"";
         else if(escaped == '\\')
            value += "\\";
         else if(escaped == '/')
            value += "/";
         else if(escaped == 'u' && m_pos + 4 <= StringLen(m_text))
         {
            m_pos += 4; // solo llega así un carácter de control: no se muestra
            value += "?";
         }
         else
            return false;
         start = m_pos;
      }
      return false; // sin comilla final
   }

   bool ReadValue(string &value)
   {
      Spaces();
      if(Peek() == '"')
         return ReadText(value);
      int start = m_pos;
      while(Peek() != 0 && Peek() != ',' && Peek() != ']' && Peek() != '}' && Peek() != ' ')
         m_pos++;
      value = StringSubstr(m_text, start, m_pos - start);
      if(value == "true" || value == "false")
         return true;
      bool digit = false;
      for(int i = 0; i < StringLen(value); i++)
      {
         ushort c = StringGetCharacter(value, i);
         if(c >= '0' && c <= '9')
            digit = true;
         else if(c != '-' && c != '+' && c != '.' && c != 'e' && c != 'E')
            return false;
      }
      return digit;
   }

   bool ReadField()
   {
      int index = ArraySize(m_fields);
      ArrayResize(m_fields, index + 1);
      if(!ReadText(m_fields[index].key) || !Take(':'))
         return false;
      string value = "";
      if(!Take('['))
      {
         if(!ReadValue(value))
            return false;
         ArrayResize(m_fields[index].items, 1);
         m_fields[index].items[0] = value;
         return true;
      }
      ArrayResize(m_fields[index].items, 0);
      if(Take(']'))
         return true;
      do
      {
         if(!ReadValue(value))
            return false;
         int count = ArraySize(m_fields[index].items);
         ArrayResize(m_fields[index].items, count + 1);
         m_fields[index].items[count] = value;
      }
      while(Take(','));
      return Take(']');
   }

   int Find(const string key)
   {
      for(int i = 0; i < ArraySize(m_fields); i++)
         if(m_fields[i].key == key)
            return i;
      return -1;
   }

public:
   bool Parse(const string text)
   {
      m_text = text;
      m_pos = 0;
      m_ok = false;
      ArrayResize(m_fields, 0);
      if(!Take('{'))
         return false;
      do
      {
         if(!ReadField())
            return false;
      }
      while(Take(','));
      if(!Take('}'))
         return false;
      Spaces();
      m_ok = m_pos == StringLen(m_text);
      return m_ok;
   }

   // Falso si se ha pedido algún campo que no estaba.
   bool Ok() { return m_ok; }

   bool Has(const string key) { return Find(key) >= 0; }

   string Text(const string key)
   {
      int index = Find(key);
      if(index < 0 || ArraySize(m_fields[index].items) != 1)
      {
         m_ok = false;
         return "";
      }
      return m_fields[index].items[0];
   }

   double Number(const string key) { return StringToDouble(Text(key)); }
   ulong  Id(const string key) { return (ulong)StringToInteger(Text(key)); }

   void List(const string key, string &items[])
   {
      ArrayResize(items, 0);
      int index = Find(key);
      if(index < 0)
      {
         m_ok = false;
         return;
      }
      int count = ArraySize(m_fields[index].items);
      ArrayResize(items, count);
      for(int i = 0; i < count; i++)
         items[i] = m_fields[index].items[i];
   }
};

// Un texto listo para escribirse como valor JSON, con sus comillas.
string JsonText(const string value)
{
   string text = value;
   StringReplace(text, "\\", "\\\\");
   StringReplace(text, "\"", "\\\"");
   StringReplace(text, "\n", " ");
   StringReplace(text, "\r", " ");
   StringReplace(text, "\t", " ");
   return "\"" + text + "\"";
}
//+------------------------------------------------------------------+
